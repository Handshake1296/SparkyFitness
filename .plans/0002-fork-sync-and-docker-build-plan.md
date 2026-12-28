# Umsetzungsplan 2: Automatisierter Upstream-Sync, Docker-Image-Builds & Android-APK-Updates für den Fork

## Ziel & Ausgangslage (verifiziert)
- **Fork:** `origin` = `Handshake1296/SparkyFitness`, geforkt von Upstream `CodeWithCJ/SparkyFitness` (aktuell existiert lokal nur `origin`, noch kein `upstream`-Remote).
- **Ziel:** Änderungen aus `CodeWithCJ/SparkyFitness` automatisiert in den Fork übernehmen, bei konfliktfreiem Stand durch CI prüfen, eigene Docker-Images (Server, Frontend, optional Garmin) automatisch in GHCR bauen/publizieren, sicher auf dem eigenen Docker-Host ausrollen **und** optional signierte Android-Release-APKs über GitHub Releases + Obtainium automatisch aufs Handy verteilen.
- **Bereinigter `.github/`-Stand (Commit `854fce5f3` auf `main`):**
  - Alle 32 Upstream-spezifischen Workflows (inkl. `auto-docker-deploy.yml`, `manual-docker-deploy.yml`, `android.yml`, `schema-backup.yml`, Release-/Bot-Workflows), `.github/actions/merge-automation-pr/` und die 13 verwaisten Skripte unter `.github/scripts/` wurden bereits entfernt.
  - Verblieben sind ausschließlich `.github/workflows/ci-tests.yml`, `.github/workflows/zizmor.yml` und `.github/scripts/zizmor.test.cjs`.
  - **Konsequenz für den Upstream-Sync:** Ändert Upstream künftig eine dieser entfernten Dateien, entsteht ein `modify/delete`-Konflikt. Der Sync-Workflow löst diese unter `.github/workflows/`, `.github/scripts/` und `.github/actions/` (außer den behaltenen Dateien `ci-tests.yml`, `zizmor.yml`, `zizmor.test.cjs` und eigenen `fork-*.yml`) automatisch per `git rm` auf.
- **Workflow-Security im Repo:** `.github/workflows/zizmor.yml` prüft alle Workflow-Dateien streng mit Zizmor 1.33.1 (`--persona auditor`). Alle neuen Workflows müssen Actions per **40-Zeichen-Commit-SHA pinnen**, `persist-credentials: false` beim Checkout setzen und minimale `permissions` deklarieren.

## Implementierungsstand im lokalen Branch `fork` (2026-12-28)
- **Umgesetzt:** `ci-tests.yml` läuft auf `main` und `fork`; ein manueller Run erzwingt die gesamte Testmatrix.
- **Umgesetzt:** `.github/workflows/fork-upstream-sync.yml`, `.github/workflows/fork-docker-build.yml` und `.github/workflows/fork-android-build.yml` verwenden SHA-gepinnte Actions und minimale Job-Permissions.
- **Umgesetzt:** `docker/docker-compose.fork.yml` und `scripts/host-update.sh` setzen die Fork-Images ein und machen vor einem Rollout den verlangten `pg_dump`.
- **Umgesetzt:** `.github/workflows/README.md` beschreibt nur noch die verbliebenen Fork-Workflows und deren Secrets/Variablen.
- **Noch extern vorzunehmen:** Branch `fork` nach `origin` pushen, `fork` als GitHub-Default-Branch setzen, optionalen `FORK_SYNC_TOKEN` / Android-Signing-Secrets / `FORK_IMAGE_PLATFORMS` konfigurieren und Auto-Merge/Obtainium nach den Smoke-Tests aktivieren.

---

## 1. Branch-Strategie (entscheidend für konfliktarme Updates)

### Empfohlen: Zwei-Branch-Modell (`main` + `fork`)
- **`main`** (im Fork): bleibt ein **reiner Fast-Forward-Mirror** von `CodeWithCJ/SparkyFitness:main`. Niemals eigene Fork-Commits direkt auf `main` pushen.
- **`fork`** (Deploy-Branch, optional als Default-Branch im Fork setzen): enthält alle eigenen Features (Plan 1: HA-Waage, AI-Foto-Router, eigene Fork-Workflows).
- **Vorteile:**
  1. `main` synchronisiert sich jederzeit zu 100 % konfliktfrei mit Upstream.
  2. Upstream-PRs (z. B. ein generischer HA-Scale-Provider zu #4201) lassen sich jederzeit sauber direkt von `main` abzweigen.
  3. Upstream-Updates landen über einen automatisierten Sync-PR (`main` -> `fork`) mit CI-Gate statt per blindem Push auf den Produktions-Branch.
  4. **Merge-Commits statt Force-Push/Rebase** auf `fork`: stabile Historie für den Server/Docker-Tags und problemloses Nachverfolgen einzelner Syncs.

*(Alternative, falls bewusst nur ein Branch gewünscht ist: direktes Sync-PR von `CodeWithCJ/SparkyFitness:main` nach `Handshake1296/SparkyFitness:main` — gleicher Mechanismus, aber erschwert saubere Upstream-PRs. Empfehlung bleibt `main` + `fork`.)*

### Update-Takt: `latest_release` vs. `main`
- `CodeWithCJ/SparkyFitness:main` bewegt sich hochfrequent (mehrere Merges pro Tag inkl. DB-Migrationen).
- Der Sync-Workflow sollte per Variable/Input steuerbar sein (`SYNC_TARGET`: **`latest_release`** als stabiler Default für Self-Hosting, oder **`main`** für Bleeding-Edge):
  - **`latest_release` (empfohlen):** synchronisiert nur neue getaggte Releases (`v*`), deutlich weniger Konflikte und getestete Migrationsstände.
  - **`main`:** zieht täglich den aktuellen Upstream-Stand.

---

## 2. Einmaliges Fork-Setup auf GitHub & lokal

### 2.1 Lokales Git-Setup
1. Upstream-Remote hinzufügen (read-only):
   - `git remote add upstream https://github.com/CodeWithCJ/SparkyFitness.git`
   - `git remote set-url --push upstream DISABLED` (verhindert versehentliches Pushen nach Upstream).
2. Branch `fork` vom aktuellen `main` anlegen (`git checkout -b fork && git push -u origin fork`) und Plan-1-Änderungen + Fork-Workflows ausschließlich auf `fork` entwickeln.

### 2.2 Verbleibende Workflows im Fork (bereits bereinigt)
Mit Commit `854fce5f3` wurden alle Upstream-only-Workflows, `.github/actions/merge-automation-pr/` und die verwaisten `.github/scripts/*` bereits entfernt. Aktiv bleiben:
- `ci-tests.yml` (Tests & Validierung für Server, Frontend, Mobile, Garmin, Migrationen)
- `zizmor.yml` + `.github/scripts/zizmor.test.cjs` (Security-Check für Workflow-Änderungen)
- die bestehenden CI-Workflows `ci-tests.yml` und `zizmor.yml`
- die neuen Fork-Workflows (`fork-upstream-sync.yml`, `fork-docker-build.yml`, `fork-android-build.yml`)

### 2.3 Token für automatische Sync-PRs (wichtige GitHub-Actions-Falle)
- **Falle:** Ein PR, der mit dem eingebauten `GITHUB_TOKEN` eröffnet wird, triggert aus Schutz vor Endlosschleifen **keine** `pull_request`-Workflows (`ci-tests.yml` läuft dann nicht an!).
- **Lösung (eine wählen):**
  - **Option A (empfohlen):** Ein repo-gebundener Fine-Grained PAT (oder eigene kleine GitHub App) als Secret `FORK_SYNC_TOKEN` mit minimalen Rechten ausschließlich auf `Handshake1296/SparkyFitness` (`Contents: Read & Write`, `Pull requests: Read & Write`). Damit laufen `ci-tests.yml` und optional Auto-Merge regulär an.
  - **Option B (ohne PAT):** `GITHUB_TOKEN` nutzen und den Sync-PR-Testlauf über `workflow_call` / explizites `workflow_dispatch` anstoßen (etwas mehr YAML-Aufwand, aber null Token-Rotation).

---

## 3. Teil 1: Automatisierter Upstream-Sync-Workflow

### Neue Datei: `.github/workflows/fork-upstream-sync.yml`
- **Guard:** `if: github.repository == 'Handshake1296/SparkyFitness'` auf jedem Job (läuft niemals versehentlich in Upstream-PRs).
- **Trigger:**
  - `schedule`: z. B. täglich um 04:00 UTC (`0 4 * * *`) oder 2× pro Woche (bei `latest_release` reicht täglich, da ein No-Op nur wenige Sekunden dauert).
  - `workflow_dispatch` mit Inputs:
    - `target`: `latest_release | main` (Default: `latest_release`)
    - `auto_merge`: `boolean` (Default: `false` in der Einführungsphase, später `true` nach erfolgreichem CI-Check)
- **Concurrency:** `group: fork-upstream-sync`, `cancel-in-progress: false`.
- **Ablauf:**
  1. **Mirror aktualisieren (`main`):**
     - `CodeWithCJ/SparkyFitness` fetchen (Ziel-Ref: neuester `v*`-Release-Tag bei `latest_release`, sonst `upstream/main`).
     - `main` im Fork per Fast-Forward auf den Upstream-Stand bringen (`git push origin upstream_ref:refs/heads/main`).
     - Prüfen, ob `fork` bereits alle Commits dieses Stands enthält (`git merge-base --is-ancestor <target_sha> origin/fork`). Falls ja -> sauber beenden („already up to date“).
  2. **Sync-Branch erstellen/aktualisieren (`sync/upstream-<tag-oder-datum>`):**
     - Checkout `origin/fork` (bzw. `origin/main`, falls im 1-Branch-Betrieb direkt auf `main` gearbeitet wird), Merge von `<target_sha>` mit `--no-edit` versuchen.
     - **Automatische Sonderregeln für bekannte Nicht-Code-Konflikte:**
       - `db_schema_backup.sql`: Da der Fork `db_schema_backup.sql` nie manuell pflegt, Konflikte ausschließlich auf dieser Datei automatisch zugunsten von Upstream (`git checkout --theirs db_schema_backup.sql`) auflösen.
       - Gelöschte Upstream-Workflows/Skripte (`.github/workflows/*`, `.github/scripts/*`, `.github/actions/*` außer `ci-tests.yml`, `zizmor.yml`, `zizmor.test.cjs` und `fork-*.yml`): `modify/delete`-Konflikte automatisch per `git rm` zugunsten des Forks auflösen, damit sie nicht versehentlich wieder auftauchen.
  3. **Fall A — Sauberer Merge:**
     - Sync-Branch pushen und per GitHub API (`actions/github-script`, SHA-gepinnt) einen PR `sync/upstream-... -> fork` eröffnen bzw. einen bestehenden offenen Sync-PR aktualisieren (inkl. Kurzliste der neuen Upstream-Commits / Release-Notes-Link und Hinweis, ob neue SQL-Migrationen enthalten sind!).
     - `ci-tests.yml` läuft automatisch auf dem PR (bei Option A mit `FORK_SYNC_TOKEN`) und ist im Fork bereits für `branches: [main, fork]` erweitert. Bei Option B (nur `GITHUB_TOKEN`) muss der Sync nach dem Push zusätzlich `gh workflow run ci-tests.yml --ref <sync-branch>` auslösen, weil PRs eines `GITHUB_TOKEN` keine weiteren PR-Workflows triggern.
     - **Umgesetzt statt einer doppelt gepflegten `fork-ci.yml`:** Die beibehaltene `.github/workflows/ci-tests.yml` triggert jetzt für `branches: [main, fork]` (Push, PR und `workflow_dispatch`). Release-Workflows enthalten zusätzlich eigene Validierungs-Gates, damit kein Image/APK bei fehlendem Validation-Run publiziert wird.
     - Wenn `auto_merge == true` und alle Checks grün sind -> PR per GitHub Auto-Merge mergen (Merge-Commit).
  4. **Fall B — Merge-Konflikte:**
     - Konfliktdateien ermitteln (`git diff --name-only --diff-filter=U`), Merge lokal abbrechen (`git merge --abort`).
     - Ein bestehendes Issue (Label `upstream-sync-conflict`) öffnen oder aktualisieren mit:
       - Upstream-Ziel-Ref/SHA,
       - Liste der betroffenen Konfliktdateien,
       - fertigem Copy-Paste-Befehl zur lokalen Auflösung (`git fetch upstream && git checkout fork && git merge <target_sha>`).
     - Kein kaputter Push, laufende Docker-Images bleiben unangetastet.

### Typische Konflikt-Hotspots (Dokumentation für schnelle Auflösung)
Durch Plan 1 werden voraussichtlich folgende Dateien bei Upstream-Updates gelegentlich konfligieren:
1. `SparkyFitnessServer/models/preferenceRepository.ts` — **höchstes Konfliktrisiko**, weil die SQL-Queries handgezählte Positionsparameter (`$41`, `$42`, ...) nutzen (`tests/preferenceRepository.test.ts` prüft die Indizes).
2. `SparkyFitnessServer/SparkyFitnessServer.ts` — Route-Registrierungsliste (meist trivialer Add/Add-Konflikt).
3. `SparkyFitnessFrontend/public/locales/en/translation.json` — neue i18n-Keys am selben Blockende.
4. `docker/nginx.conf`, `docker/.env.example`, `docker/docker-compose.*.yml`.

---

## 4. Teil 2: Automatisierter Docker-Image-Build (`ghcr.io`)

### Neue Datei: `.github/workflows/fork-docker-build.yml`
- **Guard:** `if: github.repository == 'Handshake1296/SparkyFitness'`.
- **Registry & Auth:** GitHub Container Registry (`ghcr.io`) mit dem eingebauten **`GITHUB_TOKEN`** — **keine externen Secrets/PATs nötig**.
  - Job-Permissions: `contents: read`, `packages: write`, `attestations: write`, `id-token: write`.
  - Image-Namen (kleingeschrieben):
    - `ghcr.io/handshake1296/sparkyfitness-server`
    - `ghcr.io/handshake1296/sparkyfitness-frontend`
    - `ghcr.io/handshake1296/sparkyfitness-garmin` (optional: nur bauen, wenn `SparkyFitnessGarmin/**` geändert wurde oder per `workflow_dispatch` explizit angefordert).
- **Trigger:**
  - `push` auf `branches: [fork]` (nur bei Änderungen an `SparkyFitnessServer/**`, `SparkyFitnessFrontend/**`, `SparkyFitnessGarmin/**`, `shared/**`, `docker/**`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `patches/**`, `version.txt`, `.github/workflows/fork-docker-build.yml`).
  - `workflow_dispatch` mit Inputs:
    - `service`: `all | server | frontend | garmin` (Default: `all`)
    - `platforms`: `linux/amd64 | linux/arm64 | linux/amd64,linux/arm64` (Default passend zum eigenen Host wählen — Single-Arch `linux/amd64` baut ca. 3–4× schneller als QEMU-Multi-Arch!)
    - `custom_tag`: optionaler Zusatz-Tag (z. B. `test-scale`).
- **Concurrency:** `group: fork-docker-build`, `cancel-in-progress: false` (damit ein laufender Push auf `fork-latest` sauber beendet wird und ältere Builds nicht neuere überschreiben).
- **Build-Pipeline (Jobs):**
  1. **`detect-changes`:** Ermittelt per `dorny/paths-filter` (SHA-gepinnt), welche Services sich seit dem letzten Commit wirklich geändert haben (bei `workflow_dispatch` gilt `inputs.service`).
  2. **`validate-gate` (vor dem Push!):**
     - Führt die schnelle Validierung (`shared` validate, `SparkyFitnessServer` `pnpm run validate` + `pnpm test`, `SparkyFitnessFrontend` `pnpm run validate` + `pnpm test`) aus — **Images werden niemals gepusht, wenn Tests oder Typecheck fehlschlagen!**
     - Bei DB-Migrations-Änderungen zusätzlich Migration-Smoke-Test gegen `postgres:18.3-alpine` (wie in `ci-tests.yml`).
  3. **`build-server` / `build-frontend` / `build-garmin`** (parallel, `needs: [detect-changes, validate-gate]`):
     - Bestehende Dockerfiles unverändert nutzen:
       - Server: `context: .`, `file: docker/Dockerfile.backend`
       - Frontend: `context: .`, `file: docker/Dockerfile.frontend`
       - Garmin: `context: SparkyFitnessGarmin`, `file: docker/Dockerfile.garmin_microservice`
     - **Getrennte GHA-Cache-Scopes** (`cache-from: type=gha,scope=fork-server`, `cache-to: type=gha,mode=max,scope=fork-server` — analog `fork-frontend`, `fork-garmin`), damit sich die Layer-Caches nicht gegenseitig überschreiben.
     - **Tagging-Strategie (für verlässliches Rollback):**
       - `fork-latest` (laufender Produktions-Tag des Forks)
       - `sha-<7-char-sha>` (unveränderlich, punktgenaues Rollback)
       - `<version.txt>-fork-<YYYYMMDD>` (zeigt sofort den enthaltenen Upstream-Stand)
     - Optional: OCI-Build-Provenance-Attestation (`actions/attest-build-provenance`, SHA-gepinnt wie in `auto-docker-deploy.yml`).
  4. **Image-Retention (optionaler monatlicher Cleanup-Job):**
     - Alte ungetaggte Manifeste und ältere `sha-*`-Images (z. B. die letzten 10 behalten) über GHCR-API aufräumen, damit das Paket-Kontingent schlank bleibt.

---

## 5. Teil 3: Sicheres Rollout & Rollback auf dem eigenen Docker-Host

### 5.1 Compose-Override statt Änderungen an `docker/docker-compose.prod.yml`
Auf dem Docker-Host neben der Upstream-`docker-compose.prod.yml` eine kleine, eigene **`docker-compose.fork.yml`** ablegen und mit `docker compose -f docker-compose.prod.yml -f docker-compose.fork.yml ...` starten:
```yaml
services:
  sparkyfitness-server:
    image: ghcr.io/handshake1296/sparkyfitness-server:fork-latest
    environment:
      SPARKY_FITNESS_HA_URL: ${SPARKY_FITNESS_HA_URL:-}
      SPARKY_FITNESS_HA_TOKEN: ${SPARKY_FITNESS_HA_TOKEN:-}
      SPARKY_FITNESS_HA_SCALE_ENTITY_ID: ${SPARKY_FITNESS_HA_SCALE_ENTITY_ID:-}
      SPARKY_FITNESS_HA_SCALE_STABLE_ENTITY_ID: ${SPARKY_FITNESS_HA_SCALE_STABLE_ENTITY_ID:-}

  sparkyfitness-frontend:
    image: ghcr.io/handshake1296/sparkyfitness-frontend:fork-latest
```
- **Vorteil:** `docker/docker-compose.prod.yml` bleibt unverändert; alle Upstream-Compose-Verbesserungen (z. B. neue Env-Vars oder Healthchecks) werden automatisch geerbt.
- **Registry-Zugriff:** Entweder die GHCR-Packages auf `Public` stellen (der Fork ist öffentlich; niemals Secrets in Images backen) oder auf dem Host einmalig `docker login ghcr.io` mit einem Read-Only-PAT (`read:packages`) ausführen.

### 5.2 Update-Verfahren auf dem Host (DB-Backup vor Auto-Migration!)
- **Wichtige Einsicht aus `SparkyFitnessServer/utils/dbMigrations.ts`:**
  Der Server führt beim Start automatisch jede noch nicht in `system.schema_migrations` eingetragene `.sql`-Datei aus. Ein reines Zurückrollen des Container-Images auf den vorherigen `sha-*`-Tag macht bereits ausgeführte Schema-Migrationen **nicht** rückgängig!
- **Empfohlene Rollout-Kette (statt blindem Watchtower):**
  1. **Benachrichtigung bei neuem Image** (z. B. per **Diun** auf dem Host oder GitHub-Workflow-Webhook an Home Assistant / ntfy) — oder das mitgelieferte Update-Skript [`scripts/host-update.sh`](../scripts/host-update.sh):
  2. **Pre-Upgrade-Backup:** `docker exec sparkyfitness-db pg_dump -U "$SPARKY_FITNESS_DB_USER" -Fc "$SPARKY_FITNESS_DB_NAME" > backups/pre-upgrade-$(date +%F-%H%M).dump` (Retention z. B. letzte 14 Dumps).
  3. **Pull & Recreate:** `docker compose -f docker-compose.prod.yml -f docker-compose.fork.yml pull && docker compose -f docker-compose.prod.yml -f docker-compose.fork.yml up -d --wait`.
  4. **Health-Check verifizieren:** `sparkyfitness-server` meldet über `/api/health/ready` erst `healthy`, wenn alle Migrationen erfolgreich gelaufen sind (`Dockerfile.backend` Healthcheck).
  5. **Rollback-Pfad bei Fehler:** Image-Tag auf den vorherigen `sha-<alt>` pinnen; falls bereits eine neue Migration gelaufen ist, den Pre-Upgrade-Dump aus Schritt 2 einspielen.
- *(Falls doch vollautomatisches Ausrollen per Watchtower/Komodo/CD gewünscht ist: zwingend über Pre-Update-Hook den `pg_dump` aus Schritt 2 vorschalten und nur die beiden Services `sparkyfitness-server` + `sparkyfitness-frontend` per Label einschließen — niemals `sparkyfitness-db` automatisch upgraden!)*

---

## 6. Teil 4: Automatisierte Android-APK-Builds & App-Updates (GitHub Releases + Obtainium)

### Ziel & Einordnung
- Solange der Fork-Server alle neuen Felder `.optional()` hält, funktioniert auch die offizielle Upstream-Android-App weiter. Sobald eigene Mobile-Änderungen (z. B. AI-Settings-Dropdowns aus Plan 1 Teil P1 oder `useLiveScale` in `SparkyFitnessMobile`) auf dem Handy landen sollen, baut ein eigener Fork-Workflow signierte Release-APKs und verteilt sie automatisch über GitHub Releases an **Obtainium** auf Android — komplett kostenlos auf `ubuntu-latest`, ohne Play Store und ohne EAS-Abo.
- **Warum GitHub Releases + Obtainium statt OTA (`expo-updates`):** `expo-updates` ist in `SparkyFitnessMobile/package.json` nicht installiert und kann ohnehin keine nativen Updates (Health Connect, Kamera, Expo-SDK-Upgrades) ausliefern. Obtainium überwacht GitHub Releases direkt ohne eigenen F-Droid-Index und installiert Updates per 1-Tap (mit Shizuku optional vollautomatisch im Hintergrund).

### Einmaliges Signing-Setup (Pflicht)
1. **Eigenen Release-Keystore erzeugen** (lokal, sicher in Passwortmanager/Backup ablegen — bei Verlust ist kein In-Place-Update mehr möglich!):
   - `keytool -genkeypair -v -storetype PKCS12 -keystore sparky-fork-release.keystore -alias sparky-fork -keyalg RSA -keysize 2048 -validity 10000`
2. **GitHub Secrets im Fork anlegen** (Repository Secrets, kein `environment: release`-Approval-Gate nötig):
   - `ANDROID_KEYSTORE_BASE64` (Base64-kodierte `.keystore`-Datei)
   - `ANDROID_RELEASE_KEY_ALIAS`
   - `ANDROID_RELEASE_STORE_PASSWORD`
   - `ANDROID_RELEASE_KEY_PASSWORD`
   - Optional: `GOOGLE_MAPS_ANDROID_API_KEY` (nicht zwingend: laut `SparkyFitnessMobile/app.config.ts` fällt Android ohne Key automatisch auf OpenStreetMap / MapLibre zurück).
3. **Bereits vorhandene Gradle-Verdrahtung wiederverwenden:** `SparkyFitnessMobile/plugins/withWearOs.ts` injiziert bereits das Lesen von `SPARKY_RELEASE_STORE_FILE`, `SPARKY_RELEASE_STORE_PASSWORD`, `SPARKY_RELEASE_KEY_ALIAS` und `SPARKY_RELEASE_KEY_PASSWORD` in `android/app/build.gradle` — es sind keine Code-Änderungen an `app.config.ts` nötig.
4. **Parallelinstallation vs. Ersetzen der Upstream-App:**
   - Wegen der eigenen Signatur kann Android die Fork-APK **nicht** über die offizielle Play-Store-/Upstream-App installieren.
   - Entweder die offizielle App einmalig deinstallieren **oder** im Workflow eine eigene `applicationId` (z. B. `com.SparkyApps.SparkyFitnessMobile.fork`) setzen, falls beide Apps parallel auf dem Handy laufen sollen.
   - **Hinweis zu NFC-Action-Tags (`tag.sparkyfitness.com`):** `assetlinks.json` enthält den Upstream-Signatur-Fingerprint; Web-Links von NFC-Tags zeigen daher ggf. einen Android-App-Auswahldialog (der In-App-NFC-Scanner funktioniert unverändert).

### Neue Datei: `.github/workflows/fork-android-build.yml`
- **Guard:** `if: github.repository == 'Handshake1296/SparkyFitness'`.
- **Permissions:** `contents: write` (ausschließlich für das Anlegen/Hochladen des GitHub Releases per eingebautem `GITHUB_TOKEN`).
- **Trigger:**
  - `push` auf den Deploy-Branch (`fork` bzw. `main`) bei Änderungen an `SparkyFitnessMobile/**`, `shared/**`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `patches/**`, `.github/workflows/fork-android-build.yml`.
  - `workflow_dispatch` mit Inputs:
    - `abis`: `arm64-v8a` (Default für moderne Android-Handys, deutlich schneller & kleinere APK) oder `armeabi-v7a,arm64-v8a,x86_64`
    - `build_wearos`: `boolean` (Default: `false`; nur aktivieren, wenn eine Wear-OS-Uhr genutzt wird — wird dann mit demselben Keystore signiert, damit der Data Layer verbindet)
    - `prerelease`: `boolean` (Default: `false`, sodass Obtainium Releases standardmäßig als reguläres Update erkennt)
- **Concurrency:** `group: fork-android-build`, `cancel-in-progress: true` (spart Runner-Minuten bei schnellen aufeinanderfolgenden Pushes).
- **Build-Pipeline (Jobs):**
  1. **`validate-mobile` (Gate vor dem nativen Build):**
     - `shared`: `pnpm run validate`
     - `SparkyFitnessMobile`: `pnpm run validate` + `pnpm exec jest --watchman=false --runInBand` (kein 20-Minuten-Gradle-Build bei kaputtem TS/Lint/Tests!).
  2. **`build-android-apk` (`needs: [validate-mobile]`, `runs-on: ubuntu-latest`):**
     - **Tooling (SHA-gepinnt):** `actions/checkout` (`persist-credentials: false`), `actions/setup-java` (Temurin JDK 17), `pnpm/action-setup`, `actions/setup-node` (Node 20/22 wie im Upstream-Build prüfen), `actions/cache` für Gradle (`~/.gradle/caches`, `~/.gradle/wrapper`) und Android-NDK/Build-Cache.
     - **Prebuild & Speicher-Tuning** (übernommen aus dem bewährten Upstream-Setup):
       - `pnpm install --frozen-lockfile`
       - `cd SparkyFitnessMobile && APP_VARIANT=production npx expo prebuild --platform android`
       - `android/gradle.properties`: `org.gradle.jvmargs=-Xmx6144m -XX:MaxMetaspaceSize=1024m`, `reactNativeArchitectures=${{ inputs.abis || 'arm64-v8a' }}`, `org.gradle.caching=true`, `org.gradle.workers.max=2` (verhindert OOM-Daemon-Kills auf GitHub-Runnern).
       - `echo "sdk.dir=$ANDROID_HOME" > SparkyFitnessMobile/android/local.properties`
       - `./gradlew :react-native-async-storage_async-storage:generateCodegenArtifactsFromSchema`
     - **Streng monoton steigender `versionCode` (kritisch für Android-Updates!):**
       - Weder `app.json` noch `app.config.ts` setzen eine `android.versionCode` (`expo prebuild` schreibt sonst immer `1` -> Android erkennt In-Place-Updates nicht zuverlässig).
       - Direkt nach `expo prebuild` im Workflow (ohne Repo-Dateien zu verändern -> null Merge-Konflikte!):
         - `VERSION_CODE=$(( $(date -u +%s) / 60 ))` (oder `10000 + github.run_number`) in `SparkyFitnessMobile/android/app/build.gradle` auf `versionCode` patchen und `versionName` auf `<pkg-version>-fork.<run_number>` setzen.
         - Bei `build_wearos == true` zusätzlich `SPARKY_WEAR_VERSION_CODE` setzen (bereits in `targets/wearos/build.gradle.tmpl` unterstützt).
     - **Keystore dekodieren** (`umask 077`, nach Build im `if: always()`-Step sicher entfernen) und **nur APK bauen**:
       - `./gradlew :app:assembleRelease --stacktrace` (kein `.aab` nötig ohne Play Store).
       - Optional bei `build_wearos == true`: `./gradlew :wearos:testDebugUnitTest :wearos:assembleRelease --stacktrace`.
     - **Release veröffentlichen (`gh release create`):**
       - Tag: `android-v<pkg-version>-b<github.run_number>` (eindeutig & sauber sortierbar für Obtainium; stört keine Docker- oder Upstream-`v*`-Tags).
       - Asset-Dateiname stabil/erkennbar halten: `sparkyfitness-fork-<version>-b<run_number>-<abi>.apk` (plus optional `sparkyfitness-wearos-fork-<version>-b<run_number>.apk`) sowie `SHA256SUMS.txt`.
     - **Release-Retention (optional):** Nur die letzten z. B. 5–10 `android-v*`-Releases behalten, ältere automatisch löschen, damit die Release-Liste übersichtlich bleibt.

### Einrichtung auf dem Android-Handy (Obtainium)
1. **Obtainium** installieren (F-Droid oder GitHub Releases).
2. *Add App* -> URL: `https://github.com/Handshake1296/SparkyFitness`.
3. **Filter-Einstellungen in Obtainium:**
   - Tag-/Release-Filter (RegEx): `^android-v` (ignoriert ggf. vorhandene andere Releases).
   - APK-Filter (RegEx): `sparkyfitness-fork-.*\.apk$` (verhindert Verwechslung mit einer eventuellen `wearos`-APK).
   - *Sort by date* / *Fallback to older releases*: aktivieren.
4. Hintergrund-Prüfintervall einstellen (z. B. alle 6 Stunden). Optional mit **Shizuku** koppeln für stilles Auto-Update ohne manuelles Tippen.

---

## 7. Migrations-Disziplin im Fork (kritisch für langfristige Sync-Fähigkeit)

Verifiziert in `SparkyFitnessServer/utils/dbMigrations.ts`:
- `system.schema_migrations` prüft auf exakte **Dateinamen** (`name VARCHAR(255) NOT NULL UNIQUE`) und sortiert alle `.sql`-Dateien lexikographisch.
- Verbindliche Regeln für eigene Fork-Migrationen (z. B. Plan 1 Teil P1 `fast_vision_ai_service_id` / `gate_ai_service_id`):
  1. **Niemals umbenennen**, sobald eine Migration einmal in Produktion gelaufen ist (sonst wird sie ein zweites Mal ausgeführt).
  2. **Immer idempotent** formulieren (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS`), und **keine** `BEGIN;`/`COMMIT;`-Blöcke oder `CREATE INDEX CONCURRENTLY` verwenden (enforced by `tests/migrationFiles.test.ts`).
  3. **Eindeutige Namenskonvention:** `YYYYMMDDHHMMSS_fork_<beschreibung>.sql`, damit Dateinamen nie mit Upstream-Migrationen kollidieren.
  4. **Schema-Backup nicht im Fork bearbeiten:** `db_schema_backup.sql` bei Syncs immer von Upstream übernehmen.
  5. **RLS-Matrix nicht vergessen:** Bei neuen Tabellen `rls_policies.sql` + `DOMAIN`-Map in `tests/rlsPermissionMatrix.integration.test.ts` pflegen, damit der Migrations-CI-Job beim nächsten Upstream-Sync grün bleibt.

---

## 8. Umsetzungs- & Verifikationsschritte

### Schritte
1. **Lokales & GitHub-Setup:** `upstream`-Remote anlegen, Branch-Modell endgültig festlegen (`main` + `fork` oder direkt auf `main`), Zielarchitektur des Docker-Hosts klären (`amd64` vs. `arm64`), `FORK_SYNC_TOKEN` (Option A) oder `GITHUB_TOKEN` (Option B) entscheiden sowie einmalig Android-Signing-Keystore erzeugen und als Repository Secrets hinterlegen.
2. **Fork-CI-Routing** in `.github/workflows/ci-tests.yml`: Pushes, PRs gegen `fork` sowie manuelle Runs nutzen dieselbe Server-/Frontend-/Mobile-/Shared-/Garmin-/Migrations-CI wie `main`; dafür wurde bewusst keine doppelte `fork-ci.yml` angelegt.
3. **Sync-Workflow** `.github/workflows/fork-upstream-sync.yml`: Upstream-Sync (Default `SYNC_TARGET=latest_release`, `auto_merge=false` zum Start), automatische Konfliktauflösung für `db_schema_backup.sql` und gelöschte Upstream-Workflows/Skripte, Konflikt-Issue bei echten Code-Konflikten.
4. **Docker-Build-Workflow** `.github/workflows/fork-docker-build.yml`: Path-Filter, vorgeschaltetes `validate-gate`, Build & Push nach `ghcr.io/handshake1296/sparkyfitness-{server,frontend,garmin}` mit getrennten GHA-Cache-Scopes und `fork-latest` + `sha-*` + `<version>-fork-<datum>` Tags.
5. **Android-APK-Workflow** `.github/workflows/fork-android-build.yml`: Path-Filter auf `SparkyFitnessMobile/**` & `shared/**`, vorgeschaltetes `validate-mobile`, `arm64-v8a`-Release-APK mit monoton steigendem `versionCode`, Upload auf GitHub Release (`android-v*`) für Obtainium.
6. **Host-Deployment-Konfiguration & Obtainium:** `docker/docker-compose.fork.yml` + `scripts/host-update.sh` (inkl. `pg_dump` vor Pull, nur Pull/Recreate der beiden App-Services und `up -d --wait`); Obtainium auf dem Android-Handy mit den oben genannten Filtern einrichten.

### Verifikation (vor produktiver Aktivierung)
1. **Workflow-Security lokal prüfen:** Zizmor-Check gemäß `.github/workflows/README.md` auf alle neuen `.github/workflows/fork-*.yml` laufen lassen (`0` neue Findings).
2. **Sync-Dry-Run:** `fork-upstream-sync.yml` manuell per `workflow_dispatch` mit `auto_merge: false` auslösen -> prüfen, dass ein sauberer Sync-PR entsteht (und bei fehlender Differenz sauber als No-Op endet).
3. **Docker-Build-Test:** `fork-docker-build.yml` per `workflow_dispatch` (`service: all`, `custom_tag: smoke`) auslösen -> prüfen, dass `validate-gate` läuft, beide Images auf `ghcr.io/handshake1296/...` erscheinen und Layer-Cache beim zweiten Lauf greift.
4. **Host-Test-Deployment:** Mit `docker-compose.prod.yml` + `docker-compose.fork.yml` (gegen eine Test-DB oder nach frischem `pg_dump`) pullen, starten, `/api/health/ready` == `200` und Frontend-Auslieferung prüfen.
5. **Android-Update-End-to-End-Test:** Zwei aufeinanderfolgende `workflow_dispatch`-Läufe von `fork-android-build.yml` ausführen -> erste APK per Obtainium installieren, anmelden, zweiten Release-Build per Obtainium als In-Place-Update drüberinstallieren (prüfen: höherer `versionCode`, Session/Daten bleiben erhalten).
6. **Auto-Merge erst nach 2–3 sauberen manuellen Sync-Zyklen** optional auf `true` stellen.

### Offene Punkte (vor Umsetzung klären)
- Welche CPU-Architektur hat der Docker-Host (`linux/amd64` oder `linux/arm64`)?
- Sollen Updates auf `latest_release` (stabiler, empfohlen) oder auf `upstream/main` (täglich aktuell) synchronisiert werden?
- Sollen die GHCR-Packages `public` sein (kein Host-Login nötig) oder `private` (mit `read:packages`-PAT auf dem Host)?
- Wird `sparkyfitness-garmin` auf dem Host genutzt (bestimmt, ob Garmin standardmäßig mitgebaut wird)?
- Android-App: soll die Fork-APK dieselbe `applicationId` (`com.SparkyApps.SparkyFitnessMobile`, ersetzt die Play-Store-App) oder eine eigene `.fork`-ID (Parallelinstallation) verwenden, und wird eine Wear-OS-Uhr benötigt?
