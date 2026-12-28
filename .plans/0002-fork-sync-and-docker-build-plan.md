# Umsetzungsplan 2: Automatisierter Upstream-Sync & Docker-Image-Builds für den Fork

## Ziel & Ausgangslage (verifiziert)
- **Fork:** `origin` = `Handshake1296/SparkyFitness`, geforkt von Upstream `CodeWithCJ/SparkyFitness` (aktuell existiert lokal nur `origin`, noch kein `upstream`-Remote).
- **Ziel:** Änderungen aus `CodeWithCJ/SparkyFitness` automatisiert in den Fork übernehmen, bei konfliktfreiem Stand durch CI prüfen, eigene Docker-Images (Server, Frontend, optional Garmin) automatisch in GHCR bauen/publizieren und sicher auf dem eigenen Docker-Host ausrollen — ohne bei jedem Upstream-Sync Merge-Konflikte an Upstream-Workflows zu erzeugen.
- **Bestehende Docker-Workflows im Repo (nicht geeignet zum direkten Umbau):**
  - `.github/workflows/auto-docker-deploy.yml` und `.github/workflows/manual-docker-deploy.yml` erfordern `environment: release`, Docker-Hub-Secrets (`DOCKER_USERNAME`/`DOCKER_PASSWORD`), einen `GHCR_TOKEN`-PAT und erzwingen Release-Tags über `.github/scripts/check-release-version.cjs`. In `manual-docker-deploy.yml` ist außerdem `codewithcj/sparkyfitness` hart einkodiert.
  - **Wichtig:** Bestehende Upstream-Workflows **nicht editieren oder löschen** (sonst entstehen bei jedem Upstream-Sync Merge-Konflikte). Stattdessen eigene, klar getrennte Fork-Workflows als neue Dateien anlegen und nicht benötigte Upstream-Workflows einmalig in der GitHub-UI des Forks deaktivieren.
- **Workflow-Security im Repo:** `.github/workflows/zizmor.yml` prüft alle Workflow-Dateien streng mit Zizmor 1.33.1 (`--persona auditor`). Alle neuen Workflows müssen Actions per **40-Zeichen-Commit-SHA pinnen**, `persist-credentials: false` beim Checkout setzen und minimale `permissions` deklarieren.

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

### 2.2 Upstream-Workflows im Fork deaktivieren (GitHub UI, ohne Dateien zu ändern)
In `Handshake1296/SparkyFitness` -> *Actions* -> jeweiligen Workflow per *Disable workflow* abschalten, damit sie nicht wegen fehlender Upstream-Secrets/Apps fehlschlagen:
- `schema-backup.yml` (benötigt `SparkyFitness-Sync` GitHub App)
- `release-please.yml`, `draft-release.yml`, `release-assets.yml`, `release-published-notifier.yml`
- `auto-docker-deploy.yml`, `manual-docker-deploy.yml`
- `docs-deploy.yml`, `sync-translations.yml`, `umbrel-app-update.yml`, `umbrel-app-submit.yml`, `helm-release.yml`, `helm-chart-version.yml`, `auto-merge-bot-prs.yml`, `nix-update-hashes.yml`

Aktiv bleiben:
- `ci-tests.yml` (Tests & Validierung für Server, Frontend, Mobile, Garmin, Migrationen)
- `zizmor.yml` (Security-Check für Workflow-Änderungen)
- die neuen `fork-*.yml` Workflows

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
     - Checkout `origin/fork`, Merge von `<target_sha>` mit `--no-edit` versuchen.
     - **Sonderregel `db_schema_backup.sql`:** Da der Fork `db_schema_backup.sql` nie manuell pflegt, kann ein Konflikt ausschließlich auf dieser Datei automatisch zugunsten von Upstream (`git checkout --theirs db_schema_backup.sql`) aufgelöst werden.
  3. **Fall A — Sauberer Merge:**
     - Sync-Branch pushen und per GitHub API (`actions/github-script`, SHA-gepinnt) einen PR `sync/upstream-... -> fork` eröffnen bzw. einen bestehenden offenen Sync-PR aktualisieren (inkl. Kurzliste der neuen Upstream-Commits / Release-Notes-Link und Hinweis, ob neue SQL-Migrationen enthalten sind!).
     - `ci-tests.yml` läuft automatisch auf dem PR (bei Option A mit `FORK_SYNC_TOKEN`) — wichtig: prüfen, dass `ci-tests.yml` auch auf den Branch `fork` triggert (entweder via `workflow_call` im Sync-/Fork-CI-Workflow, da `ci-tests.yml` im Original nur `branches: [main]` trägt!).
     - **Wichtige Entdeckung zu `ci-tests.yml`:** Im Repo triggert `.github/workflows/ci-tests.yml` aktuell nur auf `branches: [main]`! Um `ci-tests.yml` nicht ändern zu müssen, ruft ein eigener schlanker Workflow `.github/workflows/fork-ci.yml` bei PRs/Pushes auf `fork` die Validierung & Tests (Server, Frontend, Migrationen, Shared) direkt aus — oder `fork-docker-build.yml` enthält einen vorgeschalteten `validate`-Job.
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
  1. **Benachrichtigung bei neuem Image** (z. B. per **Diun** auf dem Host oder GitHub-Workflow-Webhook an Home Assistant / ntfy) — oder geplantes Update-Skript (`scripts/host-update.sh` lokal auf dem Host, außerhalb des Repos):
  2. **Pre-Upgrade-Backup:** `docker exec sparkyfitness-db pg_dump -U "$SPARKY_FITNESS_DB_USER" -Fc "$SPARKY_FITNESS_DB_NAME" > backups/pre-upgrade-$(date +%F-%H%M).dump` (Retention z. B. letzte 14 Dumps).
  3. **Pull & Recreate:** `docker compose -f docker-compose.prod.yml -f docker-compose.fork.yml pull && docker compose -f docker-compose.prod.yml -f docker-compose.fork.yml up -d --wait`.
  4. **Health-Check verifizieren:** `sparkyfitness-server` meldet über `/api/health/ready` erst `healthy`, wenn alle Migrationen erfolgreich gelaufen sind (`Dockerfile.backend` Healthcheck).
  5. **Rollback-Pfad bei Fehler:** Image-Tag auf den vorherigen `sha-<alt>` pinnen; falls bereits eine neue Migration gelaufen ist, den Pre-Upgrade-Dump aus Schritt 2 einspielen.
- *(Falls doch vollautomatisches Ausrollen per Watchtower/Komodo/CD gewünscht ist: zwingend über Pre-Update-Hook den `pg_dump` aus Schritt 2 vorschalten und nur die beiden Services `sparkyfitness-server` + `sparkyfitness-frontend` per Label einschließen — niemals `sparkyfitness-db` automatisch upgraden!)*

---

## 6. Migrations-Disziplin im Fork (kritisch für langfristige Sync-Fähigkeit)

Verifiziert in `SparkyFitnessServer/utils/dbMigrations.ts`:
- `system.schema_migrations` prüft auf exakte **Dateinamen** (`name VARCHAR(255) NOT NULL UNIQUE`) und sortiert alle `.sql`-Dateien lexikographisch.
- Verbindliche Regeln für eigene Fork-Migrationen (z. B. Plan 1 Teil P1 `fast_vision_ai_service_id` / `gate_ai_service_id`):
  1. **Niemals umbenennen**, sobald eine Migration einmal in Produktion gelaufen ist (sonst wird sie ein zweites Mal ausgeführt).
  2. **Immer idempotent** formulieren (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS`), und **keine** `BEGIN;`/`COMMIT;`-Blöcke oder `CREATE INDEX CONCURRENTLY` verwenden (enforced by `tests/migrationFiles.test.ts`).
  3. **Eindeutige Namenskonvention:** `YYYYMMDDHHMMSS_fork_<beschreibung>.sql`, damit Dateinamen nie mit Upstream-Migrationen kollidieren.
  4. **Schema-Backup nicht im Fork bearbeiten:** `db_schema_backup.sql` bei Syncs immer von Upstream übernehmen.
  5. **RLS-Matrix nicht vergessen:** Bei neuen Tabellen `rls_policies.sql` + `DOMAIN`-Map in `tests/rlsPermissionMatrix.integration.test.ts` pflegen, damit der Migrations-CI-Job beim nächsten Upstream-Sync grün bleibt.

---

## 7. Umsetzungs- & Verifikationsschritte

### Schritte
1. **Lokales & GitHub-Setup:** `upstream`-Remote anlegen, Branch `fork` erzeugen, nicht benötigte Upstream-Workflows in der Fork-UI deaktivieren, Zielarchitektur des Docker-Hosts klären (`amd64` vs. `arm64`) und entscheiden, ob `FORK_SYNC_TOKEN` (Option A) oder `GITHUB_TOKEN` (Option B) genutzt wird.
2. **Fork-CI-Workflow** `.github/workflows/fork-ci.yml`: führt Tests/Validierung für PRs auf `fork` aus (da Upstream `ci-tests.yml` nur auf `main` triggert). Alle Actions SHA-gepinnt, minimale Permissions.
3. **Sync-Workflow** `.github/workflows/fork-upstream-sync.yml`: Fast-Forward-Mirror auf `main`, automatischer Merge-PR auf `fork` (Default `SYNC_TARGET=latest_release`, `auto_merge=false` zum Start), Konflikt-Issue bei Merge-Konflikten, automatische Übernahme von `db_schema_backup.sql`.
4. **Docker-Build-Workflow** `.github/workflows/fork-docker-build.yml`: Path-Filter, vorgeschaltetes `validate-gate`, Build & Push nach `ghcr.io/handshake1296/sparkyfitness-{server,frontend,garmin}` mit getrennten GHA-Cache-Scopes und `fork-latest` + `sha-*` + `<version>-fork-<datum>` Tags.
5. **Host-Deployment-Konfiguration:** `docker-compose.fork.yml` + lokales `host-update.sh` (inkl. `pg_dump` vor Pull, `up -d --wait`, `/api/health/ready`-Check).

### Verifikation (vor produktiver Aktivierung)
1. **Workflow-Security lokal prüfen:** Zizmor-Check gemäß `.github/workflows/README.md` auf alle neuen `.github/workflows/fork-*.yml` laufen lassen (`0` neue Findings).
2. **Sync-Dry-Run:** `fork-upstream-sync.yml` manuell per `workflow_dispatch` mit `auto_merge: false` auslösen -> prüfen, dass `main` fast-forwardet und bei Differenzen ein sauberer PR auf `fork` entsteht (und bei fehlender Differenz sauber als No-Op endet).
3. **Docker-Build-Test:** `fork-docker-build.yml` per `workflow_dispatch` (`service: all`, `custom_tag: smoke`) auslösen -> prüfen, dass `validate-gate` läuft, beide Images auf `ghcr.io/handshake1296/...` erscheinen und Layer-Cache beim zweiten Lauf greift.
4. **Host-Test-Deployment:** Mit `docker-compose.prod.yml` + `docker-compose.fork.yml` (gegen eine Test-DB oder nach frischem `pg_dump`) pullen, starten, `/api/health/ready` == `200` und Frontend-Auslieferung prüfen.
5. **Auto-Merge erst nach 2–3 sauberen manuellen Sync-Zyklen** optional auf `true` stellen.

### Offene Punkte (vor Umsetzung klären)
- Welche CPU-Architektur hat der Docker-Host (`linux/amd64` oder `linux/arm64`)?
- Sollen Updates auf `latest_release` (stabiler, empfohlen) oder auf `upstream/main` (täglich aktuell) synchronisiert werden?
- Sollen die GHCR-Packages `public` sein (kein Host-Login nötig) oder `private` (mit `read:packages`-PAT auf dem Host)?
- Wird `sparkyfitness-garmin` auf dem Host genutzt (bestimmt, ob Garmin standardmäßig mitgebaut wird)?
