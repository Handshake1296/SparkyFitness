# Umsetzungsplan SparkyFitness (überarbeitet nach Codebase-Review)

## Umfang (bestätigt)
- **Umfang:** Projekt 3 (Waagen-Proxy + Frontend-Hook, Docker/Web-PWA) und Projekt 4 (AI-Pointer-Konfiguration, Barcode-Shortcut, Decision-Gate Variante A, parametrischer Router Route 1/2 im Backend), plus Entwurf des Upstream-Kommentars zu #4201 / PR #4204.
- Repo-Stand: `origin` = `Handshake1296/SparkyFitness` (eigener Fork, Branch `main`). Kein HA-/Waagen-Code vorhanden.
- Upstream #4201 / PR #4204 (georanma, Draft) ist eine **direkte BLE-Anbindung (Renpho Calibra+) in der Mobile-App**, ohne Server. Sie ersetzt den HA-Proxy nicht. Unser Ansatz: HA bleibt BLE-Treiber, der Server liest die Waage über HA.

## Nicht im Plan (separat festgehalten)
Aus `projektplan_aufgaben_bersicht.md`, bewusst ausgeklammert:
- **Projekt 3, Rest:** Aufräumen HA (`food-scanner-card-v2.js`, Zwischenablage-Brücke MacroDroid/Tasker/ntfy), Hevy-Sync-Verifikation, Hintergrund-Reconciler (WHOOP/Waage -> SparkyFitness, `sync_state`), native Android-App als Deployment.
- **Projekt 4, Rest:** Variante B des Gates (Referenzfotos, siehe Teil B, "Später"), Pi-Kamera-Hardware und -Dienst, HA `ai_task`, Bestätigungs-Push, lokales Food-R1.
- **Projekt 7:** Read-only-Views / `postgres_fdw` / `analytics`-Star-Schema, PostGIS, Architektur-Tools.
- **Projekte 1, 2, 5, 6:** betreffen dieses Repo nicht (Firefly/Depot, WHOOP/BT, Display, HomePilot).

---

## Teil A: Waagen-Proxy (Backend) + `useLiveScale` (Frontend)

### Ausgangslage im Code (verifiziert)
- Express 5 Server, Routen in `SparkyFitnessServer/SparkyFitnessServer.ts`; neue Routen als `routes/v2/*.ts` mit Zod-Vertrag in `shared/src/schemas/api/`.
- **Node-Version & WebSocket:** `docker/Dockerfile.backend` läuft auf `node:26.15.1-alpine3.24` (lokal Node 22+); der globale `WebSocket`-Client ist lokal und im Container verfügbar, `ws` wird nicht benötigt.
- **URL-/SSRF-Policy:** `utils/outboundUrlPolicy.ts` schützt *nutzerkonfigurierte* URLs (AI-/Food-Provider). Die HA-URL ist eine operator-gesetzte Server-Umgebungsvariable (analog `GARMIN_MICROSERVICE_URL`), kein User-Input — daher keine Umgehung der AI-SSRF-Policy, sondern strikte URL-Formprüfung beim Start (`http:`/`https:`/`ws:`/`wss:`, keine eingebetteten Credentials; Konvertierung `http->ws`, `https->wss`, Pfad `/api/websocket`; bei selbstsigniertem LAN-TLS Hinweis auf `NODE_EXTRA_CA_CERTS`).
- **`utils/secretLoader.ts`:** Lädt `*_FILE`-Secrets nur für Präfixe `SPARKY_FITNESS_` und `BETTER_AUTH_` sowie eine kleine Allowlist (`SERVER_VARIABLES`). Deshalb konsequent das Präfix `SPARKY_FITNESS_HA_*` verwenden, damit `SPARKY_FITNESS_HA_TOKEN_FILE` automatisch unterstützt wird.
- **Graceful Shutdown:** `utils/gracefulShutdown.ts` wartet über `server.close()` auf alle offenen `ServerResponse`s. Aktive SSE-Streams müssen bei `shutdownSignal` (`utils/shutdownHooks.ts`) sofort sauber mit `res.end()` beendet werden, sonst läuft jeder Neustart mit offenem Tab ins 15-s-Timeout (Exit Code 1).
- **Reverse-Proxy:** Die Nginx-Datei ist `docker/nginx.conf` (es gibt keine `nginx.conf.template`). `location ^~ /api/` puffert ohne `proxy_http_version 1.1`; `location ^~ /mcp` in derselben Datei liefert das SSE-Vorbild. Vite-Dev-Proxy (`SparkyFitnessFrontend/vite.config.ts`) hat `timeout`/`proxyTimeout` = 120 s.
- **Frontend:** Mengenfeld in `SparkyFitnessFrontend/src/components/FoodUnitSelector.tsx` (`quantity` ist direkt die Menge in der gewählten Einheit, `ratio = quantity / (activeVariant.serving_size || 1)`; Schutz über `quantityEdited`-Ref). Frontend-Tests laufen mit **Jest** (`ts-jest`, `jsdom`), nicht Vitest.
- **Optional-Feature-Regel:** Kein Eintrag in `shared/src/features/optionalFeatures.ts`, sondern reine Server-Konfiguration: ohne konfigurierte `SPARKY_FITNESS_HA_*`-Variablen liefert `GET /api/v2/scale/status` `{ available: false }` (bzw. `/current` und `/stream` 404), und das Frontend zeigt nichts an.

### HA-Entity-Format (per HA-MCP & Live-Messung verifiziert)
- Config-Entry `ha_vesync_bt` „COSORI Nutrition Scale“ (CNS-R002S-S), Status `loaded`.
- `SPARKY_FITNESS_HA_SCALE_ENTITY_ID` = `sensor.kuche_cosori_nutrition_scale_measurement`.
  - Live verifiziert (Waage an): `-43.0`, `unit_of_measurement: g` (Float, **kann negativ sein** bei Tara-Entnahme); bei ausgeschalteter Waage `unavailable`/`unknown` ohne Attribute.
  - Dynamische `unit_of_measurement`-Werte der Integration: `g`, `oz`, `lb:oz`, `mL water`, `mL milk`, `fl oz water`, `fl oz milk`. Aktivierte Einheiten an dieser Waage: `g`, `mL water`, `mL milk`.
- Zusatz-Entities (Präfix `kuche_cosori_nutrition_scale_`): `binary_sensor.*_stable` (`on` nur bei ruhigem Gewicht), `*_tare`, `*_object_present`, `*_overload`, `*_connected`, `select.*_unit`, `button.*_tare`, `event.*_physical_controls` (`press_end` bei Taste `set`, späterer Trigger für „Waage -> Loggen“).
- Update-Takt: Integration drosselt auf 0,2 s (`STATE_THROTTLE_SECONDS`); SSE auf max. 5 Ereignisse/s begrenzen.
- **Parser-Regeln (eindeutig festgelegt):**
  - `g` -> Gramm (`1:1`).
  - `oz` -> Gramm (`* 28.3495`).
  - `mL water` -> Gramm (`1:1`, zusätzlich als Volumen `ml` nutzbar).
  - `mL milk` -> als Volumen `ml` (`1:1`) nutzbar; bei Umrechnung in Masse fester Faktor `1.03` g/mL (mit Hinweis/Unit-Info im Reading).
  - `lb:oz`, `fl oz water`, `fl oz milk` -> `grams: null`, `unit` unverändert durchreichen (UI zeigt Hinweis „Waage auf g stellen“).
  - Negative Werte (Tara-Entnahme, z. B. `-43.0 g`): im Reading als `grams: -43.0` + abgeleitetes Feld `isRemoval: true` (oder `rawGrams` + Betrag im Frontend) erhalten; niemals als negative Menge ins Tagebuch schreiben.
  - `unavailable`/`unknown`/nicht numerisch -> `connected: false`, `grams: null`.
  - Pflicht-Testfälle für den Parser: `-43.0 g`, `0 g`, `125.4 g`, `2.5 oz`, `mL water`, `mL milk`, `lb:oz`, `unavailable`, `unknown`.

### Schritte
1. **Vertrag** in `shared/src/schemas/api/Scale.api.zod.ts` (und Re-Export in `shared/src/index.ts`):
   - `ScaleReading`: `{ grams: number | null, volumeMl: number | null, unit: string | null, stable: boolean | null, connected: boolean, updatedAt: string }`
   - `ScaleStatus`: `{ available: boolean }`
2. **Konfiguration**:
   - `SPARKY_FITNESS_HA_URL`, `SPARKY_FITNESS_HA_TOKEN` (inkl. `SPARKY_FITNESS_HA_TOKEN_FILE` über `utils/secretLoader.ts`), `SPARKY_FITNESS_HA_SCALE_ENTITY_ID`, optional `SPARKY_FITNESS_HA_SCALE_STABLE_ENTITY_ID` (explizit optional, **keine** herstellerspezifische Namens-Auto-Ableitung, damit die Integration generisch für beliebige HA-Waagen bleibt; ungesetzt -> `stable: null`).
   - Optional: Zugriffskontrolle für Multi-User-Instanzen dokumentieren/konfigurieren (z. B. `SPARKY_FITNESS_HA_SCALE_ADMIN_ONLY=false` Default für Single-Household, auf Multi-User-Servern einschränkbar).
   - Env-Variablen in allen Pflichtstellen nachziehen: `docker/.env.example`, `docker/docker-compose.prod.yml`, `docker/docker-compose.dev.yml`, `docs/src/install/environment-variables.md`, `docs/components/EnvGenerator.vue`, `helm/chart/templates/` + `helm/chart/values.yaml`.
3. **Singleton-HA-Client** `SparkyFitnessServer/services/haScaleService.ts`:
   - WebSocket auf `/api/websocket`, Auth-Handshake, Subscription über **`subscribe_entities`** mit `entity_ids: [scaleEntityId, ...(stableEntityId ? [stableEntityId] : [])]` (serverseitige Filterung in HA + automatischer Initialzustand im ersten Event; kein ungefiltertes `subscribe_events` und kein kompletter `get_states`-Dump; kompaktes `a`/`c`/`r`-Event-Format vorab gegen Live-HA verifizieren).
   - Reconnect mit exponentiellem Backoff + Jitter, Drosselung auf max. 5 Events/s.
   - Lazy-Lifecycle: Verbindung erst beim ersten Abonnenten (oder explizitem `current()`-Abruf mit kurzer Idle-Haltezeit), Abbau bei 0 Abonnenten.
   - **Shutdown:** Listener auf `shutdownSignal` (`utils/shutdownHooks.ts`) schließt WebSocket, bricht Reconnect-Timer ab und benachrichtigt alle Stream-Abonnenten zum sofortigen Schließen.
4. **Routen** `SparkyFitnessServer/routes/v2/scaleRoutes.ts` unter `/api/v2/scale` (registriert in `SparkyFitnessServer.ts`):
   - `GET /status` -> `{ available: boolean }` (authentifiziert; kein 404-Spam für Clients).
   - `GET /current` -> aktuelles `ScaleReading` (404 wenn nicht konfiguriert).
   - `GET /stream` -> SSE (`Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`, Heartbeat `: ping\n\n` alle **25–30 s**, sofortiges `res.end()` bei `shutdownSignal` und Cleanup bei `req.on('close')`).
   - **Auth & Sicherheit:** `authenticate`, `requireSelfActor` (keine Delegierten), Demo-Account über `demoGuardMiddleware` ausschließen (Demo-User darf keine LAN-Waage lesen), optionales Admin-Only-Gate, Limit gleichzeitiger SSE-Streams pro Nutzer (z. B. max. 3).
   - **`docker/nginx.conf`:** eigener Block `location = /api/v2/scale/stream` analog `location ^~ /mcp` (`proxy_http_version 1.1; proxy_set_header Connection ''; proxy_buffering off;`).
5. **Server-Tests (Vitest)**:
   - Einheiten-Parser (alle Pflicht-Testfälle inkl. `-43.0 g`, `mL water`, `mL milk`, `lb:oz`, `unavailable`, `unknown`).
   - Zustandsmaschine von `haScaleService` mit gemocktem `WebSocket` (Auth, `subscribe_entities` Initial + Diff-Update, Reconnect-Backoff, `unavailable`, Shutdown über `AbortSignal`).
   - Route-Tests (`/status` mit/ohne Config, 404 auf `/current` & `/stream` ohne Config, SSE-Frames + Heartbeat + Stream-Limit, `requireSelfActor` 403 für Delegierte, Demo-Guard).
6. **Frontend-Hook** `SparkyFitnessFrontend/src/hooks/Foods/useLiveScale.ts`:
   - Zunächst `GET /api/v2/scale/status` über TanStack Query (`suppress404Toast: true`, lange `staleTime`), gecached pro Session.
   - `EventSource` auf `/api/v2/scale/stream` (mit `{ withCredentials: true }`) **nur** öffnen, wenn `available === true` **und** `enabled === true` (Dialog ist offen) — verhindert 404-Reconnect-Endlosschleifen und schont das HTTP/1.1-Verbindungslimit.
   - Rückgabe `{ grams, volumeMl, unit, connected, stable, isRemoval, isDirty, keep(), reset(), markDirty() }`.
   - `isDirty` wird **nur** durch echte Nutzereingabe (`onValueChange`) oder `keep()` gesetzt, niemals durch das Live-Update selbst.
   - Einheiten-Umrechnung über das bestehende `getConversionFactor` aus `@workspace/shared` auf `displayUnit` (Masse `g`/`kg`/`oz`/`lb`/`mg`, sowie `ml` bei `volumeMl != null`).
7. **Einbau in `SparkyFitnessFrontend/src/components/FoodUnitSelector.tsx`**:
   - Hook nur aktivieren, wenn `open === true`.
   - **Auto-Fill-Schutzregeln:** Live-Gewicht aktualisiert `quantity` nur wenn:
     - `!isDirty`,
     - `initialQuantity === undefined` (kein Überschreiben im Edit-Modus!),
     - `!preserveInitialAmountUnit` (kein Überschreiben beim Rezept-Import!),
     - `!isConverting`,
     - `!(cookedSectionShown && cookedEnabled)`,
     - kompatible Einheit (`displayUnit` konvertierbar),
     - umgerechneter Betrag `>= 0.01` (`0 g` bei leerer Waage überschreibt niemals den Startwert!).
   - Negative Tara-Werte: Betrag `Math.abs(...)` verwenden + kleines Badge „Entnommen (Tara)“.
   - Im Edit-/Rezept-/Dirty-Modus bleibt ein expliziter Button „Gewicht übernehmen“ verfügbar, solange die Waage ein gültiges Gewicht liefert.
   - Status-Anzeige („Waage verbunden“ / Stabil-Indikator / Einheiten-Hinweis bei `lb:oz` etc.).
   - Texte ausschließlich in `SparkyFitnessFrontend/public/locales/en/translation.json` pflegen.
8. **Frontend-Tests (**Jest** `ts-jest`, `jsdom`)**:
   - Hook (`useLiveScale`): kein `EventSource` bei `available: false` oder `enabled: false`; Stream-Events, `isDirty`-Schutz, `keep()`/`reset()`, Umrechnung über `getConversionFactor`.
   - `FoodUnitSelector`: füllt Menge bei neuem Food, überschreibt **nicht** bei `0 g`, Edit-Modus (`initialQuantity`), Rezept-Import (`preserveInitialAmountUnit`), `isConverting` oder aktivem `cookedEnabled`; Tara-Entnahme zeigt Betrag + Hinweis; manuelles Tippen stoppt Live-Überschreibung.
9. **Doku (Teil A)**:
   - Env-Doku in `docs/src/install/environment-variables.md` + `docs/components/EnvGenerator.vue`; kurzer Konfigurationsabschnitt in der Installationsdoku (eine eigene Seite unter `docs/src/features/` nur dann anlegen, wenn sie das `user-docs`-Format inkl. Screenshot + Sidebar-Eintrag erfüllt).
   - `SparkyFitnessServer/AGENTS.md` Source Map + `Last updated`, Root-`AGENTS.md` kurzer Eintrag.
10. **Upstream-Kommentar (nur Entwurf, nichts posten)**:
    - Ablage im Session-Ordner `files/upstream-comment-4201.md`.
    - Hinweis auf #4201 / PR #4204, Vorschlag eines generischen „HA-Scale-Provider“ (Entity-ID-basiert, kein BLE im Client) als Ergänzung zur Mobile-BLE-Lösung.
    - Multi-User-Architekturfrage direkt proaktiv adressieren (Server-Env für Single-Household vs. Per-User-Konfiguration unter `external_data_providers` / Settings) und Maintainer nach bevorzugter Richtung fragen.

### Offene Punkte (Teil A)
- Ist HA aus dem Docker-Netz des Servers erreichbar (Host/IP/TLS)? Ggf. `NODE_EXTRA_CA_CERTS` bei selbstsigniertem Zertifikat einplanen.
- Kompaktes `subscribe_entities`-Payload (`a`/`c`/`r`) einmal gegen die Live-HA-Instanz prüfen.

---

## Teil P1: Provider-neutrale AI-Service-Pointer (Voraussetzung für Teile B und D)

> **Wichtig:** Dieser Schritt war im Ursprungsplan Teil D Schritt 1, wird aber von Teil B (`gate_ai_service_id`) bereits benötigt und deshalb vorgezogen.

### Design
- Der Router und das Gate kennen nur Zeilen aus `ai_service_settings`, niemals einen konkreten `service_type` (kein OpenRouter-Bezug im Code).
- Zwei neue nullable FK-Spalten in `public.user_preferences`, analog zum bestehenden `active_vision_ai_service_id` (siehe `20260628120000_add_vision_ai_service_pointers.sql`):
  - `fast_vision_ai_service_id UUID REFERENCES public.ai_service_settings(id) ON DELETE SET NULL` (Route 1; ungesetzt -> Fallback auf `active_vision_ai_service_id` / Vision-Dienst).
  - `gate_ai_service_id UUID REFERENCES public.ai_service_settings(id) ON DELETE SET NULL` (Decision-Gate Teil B; ungesetzt -> Gate ist aus).
- Offene Designentscheidung: sollen für Admins zusätzlich globale Defaults (`default_fast_vision_ai_service_id`, `default_gate_ai_service_id`) auf `global_settings` ergänzt werden (wie `default_vision_ai_service_id`), oder bewusst nur per-User bleiben?

### Vollständige Checkliste der betroffenen Stellen
1. **Migration:** `SparkyFitnessServer/db/migrations/YYYYMMDDHHMMSS_add_photo_routing_ai_pointers.sql` (re-runnable mit `ADD COLUMN IF NOT EXISTS`). Server-Neustart (`pnpm start`) durch Nutzer ausführen lassen. **`db_schema_backup.sql` nicht manuell bearbeiten** (wird per CI nach Merge synchronisiert).
2. **RLS-Doku:** Kommentar in `SparkyFitnessServer/db/rls_policies.sql` bei `user_preferences` ergänzen (analog `active_voice_ai_service_id`: Lesen der Auswahl gewährt keinen Zugriff auf fremde `ai_service_settings`-Zeilen).
3. **Shared Zod-Schema:** `shared/src/schemas/database/UserPreferences.zod.ts` aktualisieren.
4. **Server Repositories & Services:**
   - `SparkyFitnessServer/models/preferenceRepository.ts` (Achtung: handgezählte Positionsparameter `$41`/`$42`+ exakt nachziehen!) + `SparkyFitnessServer/tests/preferenceRepository.test.ts` aktualisieren.
   - `SparkyFitnessServer/models/chatRepository.ts`: `getFastVisionAiServiceSetting(accountUserId)` und `getGateAiServiceSetting(accountUserId)` analog `getActiveVisionAiServiceSetting` (auflösen über `signedInUserIdOr`, `is_active = TRUE` prüfen).
   - `SparkyFitnessServer/routes/preferenceRoutes.ts`: prüfen, dass Delegierte diese Felder nicht für den Owner schreiben können (Owner-only `modify_policy` + ggf. Strip in `withoutOwnerOnlyWrites`).
5. **Web-UI:** `SparkyFitnessFrontend/src/types/settings.ts`, `SparkyFitnessFrontend/src/pages/Settings/AIServiceSettings.tsx` (zwei optionale Dropdowns neben dem Vision-Dropdown; Texte nur in `en/translation.json`).
6. **Mobile-UI:** `SparkyFitnessMobile/src/types/preferences.ts`, `SparkyFitnessMobile/src/hooks/useAiServices.ts`, `SparkyFitnessMobile/src/components/AiServicesSection.tsx` (gleiche zwei Dropdowns).
7. **Entwickler-Doku:** `docs/src/developer/database.md` und `docs/src/developer/database-security-tiers.md` prüfen/aktualisieren.

---

## Gemeinsame Foto-Pipeline-Architektur (Teile C, B und D)

### Tatsächliche Einstiegspunkte im Code (Korrektur gegenüber Erstentwurf)
- **`POST /api/v2/food-assistant/tasks` ist NICHT der Foto-Pfad**, sondern nur Checkpoint-Persistenz (`foodAssistantRoutes.ts`).
- Die echten Foto-Schätz-Einstiegspunkte sind genau zwei, die beide über `foodPhotoEstimationService` laufen:
  1. **REST (Mobile + künftige Pi-Kamera):** `POST /api/foods/estimate-food-photo` in `SparkyFitnessServer/routes/foodCrudRoutes.ts` (akzeptiert bereits `total_weight` und `weight_unit: 'g' | 'oz'`).
  2. **Chat-Tool (Web-PWA):** `sparky_analyze_food_image` in `SparkyFitnessServer/ai/tools/visionTools.ts` -> gerendert über `SparkyFitnessFrontend/src/components/ai/FoodPhotoEstimateToolUI.tsx` (Web nutzt ausschließlich den Chat-Pfad).

### Verbindliche Invarianten für alle Routen
1. **Strikt seiteneffektfrei im Analyse-Call:** Weder Barcode-Shortcut (Teil C) noch Decision-Gate (Teil B) schreiben während `estimate-food-photo` / `sparky_analyze_food_image` in `food_entries`! Sie liefern einen deterministischen **Vorschlag**; erst nach expliziter Nutzerbestätigung (oder einem späteren, separaten Auto-Log-Endpunkt für die Pi-Kamera) wird über `savedMealLogger.logSavedMeal` bzw. `foodPhotoLogService` / `foodEntryService` geloggt.
2. **Abwärtskompatibler Vertrag (`FoodPhotoEstimateResponse`):** Alle neuen Felder in `shared/src/schemas/api/FoodPhotoEstimate.api.zod.ts` (`route`, optionales `matched_meal`, optionales `matched_barcode_food`) müssen `.optional()` sein, damit ältere Mobile-Builds und `tests/foodPhotoContracts.test.ts` weiter bestehen.
3. **Kein blindes `haScaleService.current()`:** Das Backend zieht niemals stillschweigend die globale Küchenwaage für beliebige Foto-Uploads heran. Waagengewicht kommt entweder **explizit im Request** (`total_weight` + `weight_unit`) oder nur bei explizitem Opt-in (`use_live_scale: true`, z. B. Pi-Kamera/PWA-Button „mit Waage“), und dann ausschließlich bei `connected === true`, gültigem Betrag `>= 0.01 g`, Frische-TTL (`Date.now() - updatedAt < 30_000 ms`) und `stable === true`.

---

## Teil C: Barcode-Shortcut (vor jedem Vision-Call)

### Ausgangslage (korrigiert)
- Die reguläre Barcode-Kaskade *lokal -> Default-Provider -> Open Food Facts* liegt in **`SparkyFitnessServer/services/foodCoreService.ts` (`lookupBarcode`)** (nicht in `services/barcodeLookupService.ts`, das ausschließlich `getBarcodeAlternatives` mit `skipLocal: true` bedient).
- Im Web existiert bereits ein vollwertiger Standbild-Barcode-Decoder: `SparkyFitnessFrontend/src/lib/scannerEngines/decodeBarcodeImage.ts` (`decodeBarcodeFromImage`, inkl. Skalierung & 90°-Drehung über `@zxing/library`).

### Schritte
1. **Barcode-Erkennung:**
   - **Client-seitig (Web/Mobile):** Optionales Feld `barcode?: string` im Request-Vertrag (`POST /api/foods/estimate-food-photo` & Chat-Tool-Eingabe) erlauben; im Web beim Foto-Upload bestehendes `decodeBarcodeFromImage` wiederverwenden.
   - **Server-seitig (für Kamera-Snapshots ohne Client / Pi-Kamera):** Optionales Server-Decoding aus den übergebenen `images[]` über ein reines WASM-Paket (z. B. `zxing-wasm`, Alpine-`musl`-kompatibel ohne native `zbar`-Bindings) + bereits vorhandenes `sharp` zum Herunterskalieren/Rotieren (max. 2 Auflösungen × 2 Rotationen, strikte Bildgrößenbegrenzung).
2. **Entscheidungsregel:**
   - Validierung über `isGtinBarcode` / `utils/barcodeParam.ts` (entscheiden, ob nur GTIN/EAN/UPC oder auch Code-128/Code-39 zugelassen werden).
   - Treffer über `foodCoreService.lookupBarcode(...)` -> direkt deterministischen Vorschlag mit `route: 'barcode'` und dem gefundenen Food (skaliert auf das explizite Waagengewicht, falls vorhanden, sonst Standard-Serving) zurückliefern; **kein** Gate- und **kein** Vision-LLM-Call.
   - Kein Treffer oder ungültiger Code -> unverändert weiter zu Gate / Router.
3. **Tests (Vitest):** gültiger/ungültiger Barcode, lokaler Treffer vs. Provider/OFF-Fallback, kein Treffer -> Weiterleitung, Mengenskalierung mit/ohne Waage, Timeout/Fehler im Decoder fällt sauber auf Gate/Router zurück.
4. **Doku:** Hinweis im KI-Foto-Abschnitt.

---

## Teil B: Decision-Gate Variante A im Backend

### Ausgangslage (verifiziert)
- Meals/Templates in `SparkyFitnessServer/models/mealRepository.ts` (`searchMeals`, `getTopMeals`, `getRecentMeals`) liefern `name`, `description`, `tags`, `notes`, `serving_size`, `serving_unit`, `total_servings` und die Zutaten aus `meal_foods` (`food_name`, `brand`, `quantity`, `unit`). Es gibt **kein** Zeitfenster-Feld direkt auf `meals`.
- Loggen eines bestätigten gespeicherten Meals läuft über `SparkyFitnessServer/services/savedMealLogger.ts` (`logSavedMeal`, gleicher Pfad wie Action Tags und Meal-linked Drinks).
- AI-Calls laufen über `dispatchAiRequest` (`SparkyFitnessServer/ai/providerDispatch.ts`). Achtung: Standard-Timeout für `ollama`/`openai_compatible` ist 5 Minuten (`300_000 ms`) — das Gate **muss** ein kurzes `maxTimeoutMs` (z. B. `10_000 ms`) setzen!

### Schritte
1. **Vertrag/Design festlegen** (Kurzdoc im Session-Ordner):
   - Eingabe: `images[]`, optional `description` (Text-Modifikation), optional `scaleGrams`.
   - Strukturierte Modell-Ausgabe: `{ meal_id: string | null, confidence: number, has_modification: boolean }`.
   - Entscheidungsregel: `confidence >= MEAL_TEMPLATE_GATE_MIN_CONFIDENCE` (`0.90`, Konstante in `shared/`) **und** `!has_modification` **und** keine widersprechende Text-Modifikation -> `route: 'template'`; sonst Fallback auf Route 1 / Route 2.
2. **Template-Kandidaten** aus Postgres:
   - Top-N Meals (z. B. max. 20–30, dedupliziert aus `getTopMeals` + `getRecentMeals`, optional `searchMeals` falls `description` gesetzt) für den Ziel-Nutzer (`getClient(targetUserId, actingUserId)`).
   - Kompakte Darstellung pro Meal: `{ id, name, description, tags, ingredients: [{ name, quantity, unit }] }`. Kein DB-Dump im Prompt.
3. **Gate-Service** `SparkyFitnessServer/services/mealTemplateGateService.ts`:
   - Lädt den Dienst aus `gate_ai_service_id` (Teil P1) unter dem **authentifizierten Akteur** (`signedInUserIdOr`, RLS-konform nach `ai_service_settings_select_policy`). Ist `gate_ai_service_id` ungesetzt oder inaktiv -> sofort `null` (Gate überspringen).
   - Ein Call über `dispatchAiRequest` mit strukturiertem JSON-Schema und strengem `maxTimeoutMs` (z. B. `10_000 ms`).
   - **Prompt-Injection- & ID-Schutz:** Kandidatenliste klar als JSON-Datenblock abgrenzen; serverseitig **hart prüfen**, dass `result.meal_id` tatsächlich in der übergebenen Kandidaten-Liste existiert (und erneut über RLS lesbar ist).
   - Timeout, Parse-Fehler oder Provider-Fehler -> stilles Fallback (`null`), niemals hartes Scheitern.
4. **Einhängen & Vorschlag-Erzeugung:**
   - Aufruf nach Barcode-Shortcut und vor Vision-Schätzung.
   - Bei Treffer wird ein abwärtskompatibler Vorschlag (`route: 'template'`, `matched_meal` inkl. `meal_id`, `meal_name`, `suggested_quantity`, `suggested_unit`, `meal_foods`-Items als `FoodPhotoEstimateItem[]`) zurückgegeben — **ohne** sofort in `food_entries` zu schreiben.
   - **Waagen-Skalierung bei Templates:** Nur berechnen, wenn `scaleGrams` explizit vorhanden ist, `!has_modification` gilt und das Gesamtgewicht des Templates in Gramm eindeutig aus den `meal_foods` (alle gram-konvertierbar) oder `serving_unit` bestimmt werden kann; andernfalls `1` Standard-Portion vorschlagen + Hinweis.
   - Bestätigung in der UI (Chat-Karte / Mobile-Review) ruft zum Speichern `savedMealLogger.logSavedMeal` (über bestehenden Meal-Log-Endpunkt) auf.
5. **Sicherheit/Rechte:**
   - Meals strikt über RLS des Ziel-Profils; AI-Setting strikt über RLS des authentifizierten Akteurs; Delegierte folgen den bestehenden Diary-Rechten; Bild niemals speichern; Logs ohne Bilddaten und ohne API-Keys.
6. **Tests (Vitest):**
   - Entscheidungsmatrix: `confidence` `0.89` vs. `0.90`, `has_modification` `true`/`false`, `meal_id: null`, halluzinierte/fremde `meal_id` (wird verworfen!), `gate_ai_service_id` ungesetzt, Timeout (`maxTimeoutMs`), Provider-Fehler -> Fallback unverändert.
   - Skalierung bei gram-konvertierbarem vs. nicht-gram-konvertierbarem Template.
   - Bestätigungs-/Log-Pfad ruft `logSavedMeal` mit erwarteten Werten auf.

### Offene Punkte (Teil B)
- Konkreter Betrieb des Decision-Models (OpenRouter-Modell-ID vs. lokal über Ollama/vLLM) bestimmt Latenz und Bild-Eingabeformat.
- Vor produktivem Einschalten Trefferquote / False-Positive-Rate von Variante A mit realen eigenen Meals gegen Schwelle `0.90` messen.

### Später: Variante B (nicht in diesem Plan)
Variante A vergleicht das Foto mit **Text-Vorlagen** (Mealname + Zutaten). Variante B speichert zusätzlich **Referenzfotos** je Meal und vergleicht über Bild-Embeddings / Vision-Vergleich — höhere Treffsicherheit, aber eigener Foto-Speicher, Embedding-Pipeline und Pflegeaufwand. Erst nach Messung von Variante A entscheiden.

---

## Teil D: Parametrischer Router (Route 1 mit Waage / Route 2 ohne Waage)

### Ausgangslage (verifiziert)
- `foodPhotoEstimationService.ts` unterstützt bereits `serviceConfigId` und `weightSlot`; `scaleContext` dort ist ausschließlich die ARKit-Tischgrößenreferenz (#3131), nicht die Küchenwaage.
- `foodPhotoMatchService.ts` (`attachFoodMatches`) **hängt Matches nur an** (max. `MAX_ALTERNATES = 2`, per `tests/foodPhotoContracts.test.ts` geprüft) und **ersetzt keine Nährwerte**.
- `tests/foodPhotoContracts.test.ts` durchsucht `services/foodPhotoEstimationService.ts` per String-Suche nach dem ersten `items: {` -> jedes neue JSON-Schema muss in eine **eigene Datei**, um diesen Contract-Test nicht zu brechen!

### Entscheidungsfolge im Router
1. **Barcode-Shortcut** (Teil C) -> `route: 'barcode'` (kein LLM).
2. **Decision-Gate Variante A** (Teil B, nur wenn `gate_ai_service_id` gesetzt und Bild vorhanden) -> bei `confidence >= 0.90` & `!has_modification` -> `route: 'template'`.
3. **Route 1 (`fast_with_scale`)** — wenn explizites Waagengewicht (`scaleGrams > 0`) vorhanden ist und ein Bild analysiert wird:
   - Schnelles, günstiges Vision-Modell aus `fast_vision_ai_service_id` (Fallback: `active_vision_ai_service_id`).
   - Eigenes, kompaktes JSON-Schema in separater Datei `services/foodPhotoFastRouteSchema.ts`: `meal_summary`, `overall_confidence`, `items: [{ name, canonical_name, preparation, portion_description, share_percent }]` (relative Gewichtsanteile; bei 1 Zutat `100 %`).
   - Gramm pro Zutat deterministisch aus `scaleGrams * (share_percent / sumShares)` berechnen (Rundung mit Rest-Ausgleich, damit Summe = `scaleGrams`).
   - Abgleich über `attachFoodMatches` (nutzt lokale Foods + Provider-Kaskade).
   - **Harte Fallback-Regel auf Route 2:** Wenn das Modell mehr als z. B. 4 Zutaten / unklare Mischgerichte meldet, `share_percent` ungültig ist, ein Fehler/Timeout auftritt **oder auch nur eine Zutat kein gram-konvertierbares Match mit `match_score >= MATCH_PRESELECT_SCORE` erhält**, wird **automatisch auf Route 2** zurückgefallen (so entstehen niemals 0-kcal-Lücken!).
   - Nur wenn alle Zutaten sauber gematcht sind, werden ihre Makros/Mikros deterministisch aus `match.scaled` (bereits auf die exakten Waagen-Gramm skaliert) als `FoodPhotoEstimateResponse` mit `route: 'fast_with_scale'` zusammengesetzt.
4. **Route 2 (`strong_estimate`)** — kein Waagengewicht oder Fallback aus Route 1:
   - Bestehender `estimateFoodPhotoNutrition`-Pfad mit `active_vision_ai_service_id` (starkes Vision-/Reasoning-Modell; trägt bei vorhandenem Waagengewicht weiterhin `weightSlot` für die proportionale Verteilung), Antwort ergänzt um optionales `route: 'strong_estimate'`.

### Schritte
1. **Router-Service** `SparkyFitnessServer/services/foodPhotoRouterService.ts` (reine, gut testbare Entscheidungsfunktion):
   - Eingabe: `{ hasImages, barcode?, scaleGrams?, modificationText?, gateServiceId?, fastVisionServiceId?, strongVisionServiceId?, gateResult? }`
   - Ausgabe: `{ route: 'barcode' | 'template' | 'fast_with_scale' | 'strong_estimate', serviceConfigId?: string }`
2. **Route-1-Implementierung** (`services/foodPhotoFastRouteSchema.ts` + Orchestrierung in `foodPhotoEstimationService.ts` / `foodPhotoRouterService.ts`):
   - Kleines Schema mit Anteilen, deterministische Gewichtszuordnung, Matching über `attachFoodMatches`, strenger Fallback auf Route 2 bei unvollständigen Matches.
   - Bestehende Contract-Tests (`tests/foodPhotoContracts.test.ts` und `tests/contracts/nutrientColumnCoverage.test.ts`) unverändert grün halten.
3. **Einhängen in beide Foto-Einstiegspunkte**:
   - `POST /api/foods/estimate-food-photo` (`routes/foodCrudRoutes.ts`): akzeptiert optional `barcode` und `use_live_scale?: boolean` (neben bestehendem `total_weight`/`weight_unit`).
   - `sparky_analyze_food_image` (`ai/tools/visionTools.ts`): übergibt denselben Router-Aufruf und reicht optionales `route` + Match-Infos an `FoodPhotoEstimateToolUI` durch, sodass die UI ein dezentes Badge („Barcode“ / „Vorlage“ / „Mit Waage“ / „Geschätzt“) zeigen kann.
4. **Tests (Vitest)**:
   - Vollständige Routing-Matrix (alle Kombinationen aus Barcode, Gate, Waage, Text-only, fehlenden AI-Pointern).
   - Route 1: 1 Zutat (1:1), mehrere Zutaten (Anteilsverteilung + Rundungssumme), Fallback auf Route 2 bei ungematchter Zutat / `gram_convertible: false` / Timeout / Parse-Fehler.
   - `use_live_scale: true`: akzeptiert frisches stabiles Reading; ignoriert stale/disconnected/instabiles Reading und fällt sauber auf Route 2 zurück.
   - Bestehende Tests (`foodPhotoContracts.test.ts`, `foodPhotoEstimationRoute.test.ts`, `foodPhotoEstimationService.test.ts`, `chatbotToolsVision.test.ts`) bleiben grün.
5. **Doku (Teile B, C, D)**:
   - Aktualisierung von `docs/src/features/ai-assistant.md` (Kosten-/Qualitätshinweis, wann welche Route greift), `SparkyFitnessServer/agent-docs/source-map.md`, `SparkyFitnessServer/AGENTS.md` und Root-`AGENTS.md`.

---

## Reihenfolge (korrigiert & ohne Zirkularität)
1. **Teil A (`A1–A9`)**: Waagen-Proxy (`SPARKY_FITNESS_HA_*`, `subscribe_entities`, Shutdown-Hooks, Nginx-SSE, `useLiveScale`, `FoodUnitSelector`, Vitest + Jest).
2. **Teil P1**: Migration `fast_vision_ai_service_id` & `gate_ai_service_id` + `preferenceRepository` + `chatRepository` + Web- & Mobile-AI-Settings.
3. **Teil C**: Barcode-Shortcut (`foodCoreService.lookupBarcode`, Web-Reuse `decodeBarcodeFromImage`, optional Server-WASM-Decoder).
4. **Teil B**: Decision-Gate Variante A (`mealTemplateGateService`, seiteneffektfreier Vorschlag + Bestätigungs-Logging über `savedMealLogger`).
5. **Teil D**: Router (`foodPhotoRouterService`), Route-1-Schema in eigener Datei + strikter Fallback auf Route 2, Einhängen in `POST /api/foods/estimate-food-photo` und `sparky_analyze_food_image`.
6. **Doku & Gesamtvalidierung**.
7. **Teil A10 (Upstream-Entwurf #4201/#4204)**: jederzeit parallel möglich, nichts posten.

## Validierung (sequentiell, niemals parallel ausführen)
1. `shared/`: `pnpm run validate`
2. `SparkyFitnessServer/`: `pnpm run validate` und `pnpm test`
3. `SparkyFitnessFrontend/`: `pnpm run validate` (inkl. Knip) und `pnpm test` (**Jest**)
4. `SparkyFitnessMobile/`: `pnpm run validate` (inkl. Knip) und `pnpm exec jest --watchman=false --runInBand` (betroffen durch `shared/` **und** die AI-Settings-Dropdowns aus Teil P1)
5. `docs/`: `pnpm run build`
6. Keine Commits/Pushes ohne ausdrückliche Anweisung; `db_schema_backup.sql` nicht manuell anfassen.
