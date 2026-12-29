# FEATURE_MAP — nova-context

> Mapa de funcionalidades para agentes y humanos: **qué hace Nova Context,
> dónde vive cada cosa, qué tests la cubren y cómo verificarla** antes de
> entregar un cambio. Complementa a [README.md](README.md) y [HANDOFF.md](HANDOFF.md).
> Refleja `main`; las PRs de memoria M20b–M20g (pila #26–#35) añadirán filas
> nuevas al fusionarse.

## Cómo verificar (general)

```bash
pnpm install
pnpm db:up            # Postgres (pgvector) + Redis locales (infra/docker-compose.dev.yml)
pnpm db:migrate
pnpm build && pnpm typecheck
pnpm test             # unit (vitest en src/ de cada paquete)
pnpm test:integration # integración contra Postgres/Redis reales (services/*/test)
pnpm validate:pr      # el mismo gate que corre CI (check obligatorio "build-test")
```

El gate `tools/validation-gate` (`pnpm validate:pr`) ejecuta prerequisitos,
build, typecheck, unit, migrate e integration, y deja el reporte en
`artifacts/validation/`. Es el check obligatorio de `main`.

## Funcionalidades

### 1. Captura instantánea (Context Moments)
- **Archivos:** API `services/api/src/routes-m3.ts`, `services/api/src/app.ts`
  (`/v1/context/moments`), esquema `packages/schema/src/context-moment.ts`,
  motor `packages/context-engine/src/capture-mode.ts`, `consent.ts`.
- **Tests:** `services/api/test/integration/moments.test.ts`,
  `services/api/test/integration/m3.test.ts`, `packages/schema/src/context-moment.test.ts`,
  `packages/context-engine/src/consent-capture-mode.test.ts`.
- **Verificar:** `pnpm --filter @nova/api exec vitest run --dir test moments m3`.

### 2. Clientes de captura: extensión de navegador y browser-shell
- **Archivos:** `apps/extension/` (WXT: `entrypoints/background.ts`,
  `entrypoints/sidepanel/*`, `utils/{api,capture,capture-shortcut,consent,live,toolbar,voice}.ts`),
  `apps/browser-shell/` (Electron spike: `src/{main,capture,api-client,settings}.ts`).
- **Acceso a la pestaña:** solo `activeTab`, concedido al pulsar el icono de Nova o el atajo sobre esa pestaña.
  El clic abre el panel desde `action.onClicked` (`utils/toolbar.ts`); `openPanelOnActionClick` va en
  `false` porque en `true` Chrome no concede `activeTab` (crbug.com/40916430).
- **Atajo de teclado (ROADMAP Horizonte 1, MVP_SCOPE §3.1):** `Alt+Shift+S` abre el panel y captura la
  pestaña visible hasta la tarjeta de confirmación; no se guarda nada sin **Save moment**. Remapeable en
  `chrome://extensions/shortcuts`; el panel muestra la tecla asignada. No pide permisos nuevos y exige
  Chrome ≥116 (`sidePanel.open`). Sin consentimiento o sin cuenta solo abre el panel; con un borrador o una
  sesión Live en curso avisa y no los toca. `instant_capture_started` lleva `via: "shortcut" | "button"`.
  Código: `apps/extension/utils/capture-shortcut.ts`.
- **Tests:** `apps/extension/utils/api.test.ts`, `apps/extension/utils/capture{,-shortcut}.test.ts`,
  `apps/extension/utils/{toolbar,background}.test.ts`,
  `apps/browser-shell/test/api-client.test.ts`, `apps/browser-shell/test/capture.test.ts`,
  `services/api/test/integration/browser-shell.test.ts`.
- **Verificar:** `pnpm --filter @nova/extension test` y `pnpm --filter @nova/extension build`
  (cargar `.output/` como extensión sin empaquetar en Chrome).

### 3. Modo Live (sesión acotada con respuestas en tiempo real)
- **Archivos:** `services/api/src/routes-m3.ts` (`/v1/live/answers` y `/v1/live/answers/:id/rating`),
  `packages/context-engine/src/live-buffer.ts`, `packages/model-router/src/live/anthropic.ts`,
  `packages/schema/src/live.ts`, `apps/extension/entrypoints/sidepanel/LivePanel.tsx`.
- **Tests:** `packages/context-engine/src/live-buffer.test.ts`, `packages/model-router/src/live/live.test.ts`,
  `services/api/test/integration/m3.test.ts`, `apps/extension/utils/live-rating.test.ts`,
  `apps/extension/utils/live-tab-scope.test.ts`.
- **Alcance = la pestaña (CONTEXT_BUFFER §3.1 y §6):** `apps/extension/utils/live.ts` solo muestrea la
  pestaña donde empezó la sesión; con otra en pantalla pausa los frames, y al cerrarla, moverla de
  ventana o navegar a otro origen termina y descarta el buffer. La navegación dentro del mismo origen
  continúa. Sin implementar: purga por bloqueo de pantalla e inactividad.
- **Valorar una respuesta (👍/👎):** la API devuelve un `answer_id` con cada respuesta y el panel
  pregunta si coincidió con lo que había en pantalla. El voto se guarda en el propio evento
  `live_question_asked` (`props.rating`): uno por respuesta, el último gana, sin pregunta ni respuesta.
  Con `NOVA_ANALYTICS=off`, `answer_id` es `null` y el panel no ofrece votar.
- **Preguntar por voz (MVP_SCOPE §3.11):** se mantiene pulsado **Hold to ask** (ratón, táctil, espacio o
  Enter), se transcribe con `/v1/transcriptions` y se pregunta al soltar; "save this" dicho en voz alta guarda
  el momento. Si ya había texto escrito, otra petición en curso o la pregunta supera el límite de la API, la
  transcripción queda en el cuadro para revisarla. El micrófono solo está abierto mientras se pulsa (máximo
  60 s) y se cierra con la sesión. La espera de la transcripción **no** entra en `live_answer_latency`.
  Código: `apps/extension/utils/live-talk.ts`. Tests: `apps/extension/utils/live-talk.test.ts`.
- **Verificar:** `pnpm --filter @nova/context-engine test` y `pnpm --filter @nova/model-router test`.

### 4. Intención, transcripción y enriquecimiento (model router)
- **Archivos:** `packages/model-router/src/` (`intent/{heuristic,router,anthropic}.ts`,
  `transcription/{router,openai}.ts`, `enrichment/anthropic.ts`, `embedding/openai.ts`, `types.ts`),
  `services/api/src/routes-m1.ts` (`/v1/transcriptions`), worker `services/worker/src/enrich.ts`,
  `packages/context-engine/src/local-enrichment.ts`.
- **Tests:** `packages/model-router/src/router.test.ts`, `packages/model-router/src/intent/heuristic.test.ts`,
  `packages/context-engine/src/local-enrichment.test.ts`, `services/worker/test/integration/enrichment.test.ts`,
  `services/api/test/integration/m1.test.ts`.
- **Verificar:** `pnpm --filter @nova/model-router test`; integración del worker con `pnpm test:integration`.

### 5. Redacción de PII y redacción visual (OCR) — fail-closed
- **Archivos:** `packages/context-engine/src/redaction.ts`, `visual-redaction.ts`, `media-gate.ts`,
  `services/api/src/image-redaction.ts`, `services/api/src/ocr.ts`.
- **Tests:** `packages/context-engine/src/redaction.test.ts`, `visual-redaction.test.ts`,
  `visual-redaction-coverage.test.ts`, `services/api/src/ocr.test.ts`,
  `services/api/src/image-redaction-coverage.test.ts`,
  `services/api/test/integration/visual-redaction.test.ts`, `m19a-redaction-persistence.test.ts`,
  `m19a-visual-redaction-ocr.test.ts`, `ocr-e2e.test.ts`.
- **Verificar:** `pnpm --filter @nova/context-engine test`; `pnpm test:integration` (suites `visual-redaction`, `m19a-*`).

### 6. Memoria: búsqueda y hechos extraídos (M2 + M20a)
- **Archivos:** `services/api/src/routes-m2.ts` (`/v1/memory/search`, proyectos, acciones),
  worker `services/worker/src/memory/{fact-extractor,write-facts}.ts` (extractor heurístico +
  filtro PII para capturas `skipped`), migración `services/api/migrations/0013_m20a_memory_facts.sql`,
  `packages/schema/src/search.ts`.
- **Tests:** `services/api/test/integration/m2.test.ts`, `search-golden.test.ts`,
  `services/worker/src/memory/fact-extractor.test.ts`, `services/worker/src/memory/pii-skipped.test.ts`,
  `services/worker/test/integration/m20a-memory-facts.test.ts`.
- **Verificar:** `pnpm --filter @nova/worker test`; `pnpm test:integration` (suites `m2`, `search-golden`, `m20a-memory-facts`).
- **M20h (opt-in):** `PATCH /v1/namespaces/:slug/memory/:id` serializa escrituras concurrentes del mismo
  ítem con su bloqueo de fila cuando `NOVA_MEMORY_ITEM_LOCK=on`; si la espera supera
  `NOVA_MEMORY_ITEM_LOCK_TIMEOUT_MS` (5000 por defecto) responde `429 item_busy` + `Retry-After`.
  Apagado por defecto (comportamiento histórico). Código: `services/api/src/routes-namespaces.ts`, `env.ts`.
  Tests: `services/api/src/{env,routes-namespaces}.test.ts`, `services/api/test/integration/m20h-memory-item-lock.test.ts`.
  Protección del pool: las esperas hacen cola en memoria (`services/api/src/item-write-gate.ts`) antes de pedir
  conexión — como mucho 1 conexión por ítem y la mitad del pool en total por proceso; espera en cola, en el
  pool y en el bloqueo comparten un único plazo (→ 429). Tests: `item-write-gate.test.ts` y el bloque
  "pool protection" del test de integración.
- **M20i (PATCH y vectores):** si el `PATCH` cambia el texto guardado del hecho, sus filas de
  `memory_item_embeddings` se borran en la misma sentencia; la consolidación las recalcula como faltantes.
  Tests: `services/api/test/integration/m20i-patch-drops-embedding.test.ts`.
- **M20 búsqueda (`GET …/memory?q=`):** una consulta sin términos buscables (tokens de 1 carácter o solo
  signos: `a`, `?`, `a b`) responde 200 con `items: []` sin consultar Postgres; antes generaba un tsquery
  inválido (500). `q` solo con espacios equivale a no pasar `q`. Tests: `test/integration/m20-memory-fts.test.ts`.

### 7. Proyectos y tareas
- **Archivos:** `services/api/src/routes-m1.ts` (`/v1/tasks`, proyectos), `routes-m2.ts`, `routes-m4.ts`,
  `services/api/src/routes-project-write.ts` (`POST /v1/projects`, `PATCH /v1/context/moments/:id`:
  crear proyecto, confirmar/cambiar/desvincular proyecto y editar la intención con redacción),
  `packages/context-engine/src/suggest.ts` (`/v1/projects/suggest`),
  `packages/schema/src/{project,project-write,task,context-moment}.ts` (`listMomentsQuerySchema`),
  web `apps/web/app/{page,projects,tasks}/`.
- **Vínculo en la revisión:** `GET /v1/context/moments?link=unlinked|linked` y el mismo campo
  opcional en `POST /v1/memory/search`. Ausente, el listado y la búsqueda no filtran por vínculo
  (comportamiento histórico). No se combina con `project_id` (400). La web crea proyectos
  (`POST /v1/projects`) y confirma o quita el vínculo desde la timeline (`PATCH`).
- **Rango de tiempo en la revisión:** `captured_after` (ISO 8601, inclusivo) en
  `GET /v1/context/moments` y en `POST /v1/memory/search`; se combina con proyecto, vínculo y
  cursor. La web lo ofrece como `?since=24h|7d|30d` (ventanas móviles, no días de calendario:
  `packages/schema/src/time-range.ts`). Tests: `moment-time-filter.test.ts` y `time-range.test.ts`.
- **Tests:** `services/api/test/integration/m1.test.ts`, `m4.test.ts`, `isolation.test.ts`,
  `project-write.test.ts`, `moment-link-filter.test.ts`,
  `packages/schema/src/{project-write,moment-link}.test.ts`.
- **Verificar:** `pnpm test:integration` (suites `m1`, `m4`, `isolation`, `project-write`, `moment-link-filter`).

### 8. Acciones con aprobación humana (risk tiers)
- **Archivos:** `services/api/src/routes-m2.ts`, `routes-integrations.ts` (`/v1/actions`, preview,
  approve/reject), worker `services/worker/src/actions.ts`, `packages/schema/src/action.ts`,
  adaptadores `services/api/src/adapters/{nova-task,notion,types}.ts`, web `apps/web/app/approvals/`.
- **Tests:** `services/worker/test/integration/actions.test.ts`, `services/api/test/integration/m2.test.ts`.
- **Verificar:** `pnpm test:integration` (suite `actions`).

### 9. Integración Notion (OAuth, destinos, media)
- **Archivos:** `services/api/src/routes-integrations.ts`, `services/api/src/integrations/notion-{oauth,api}.ts`,
  `services/api/src/adapters/notion.ts`, `packages/context-engine/src/notion-{mapping,page}.ts`,
  `services/worker/src/notion-client.ts`, web `apps/web/app/integrations/notion/`.
- **Tests:** `packages/context-engine/src/notion-mapping.test.ts`,
  `services/api/test/integration/notion.test.ts`, `notion-destinations.test.ts`, `notion-media.test.ts`,
  `services/worker/test/integration/notion-live-smoke.test.ts` (solo con credenciales reales; se omite sin ellas).
- **Verificar:** `pnpm test:integration` (suites `notion*`).

### 10. Media: almacenamiento cifrado, uso, limpieza y rotación de clave
- **Archivos:** `services/api/src/routes-media.ts`, `services/api/src/media/{media-service,object-store,cleanup}.ts`,
  `services/api/src/legacy-media.ts`, `packages/context-engine/src/{secret-box,object-store,data-url}.ts`,
  `services/worker/src/media-reader.ts`, scripts `services/api/src/db/{backfill-media,cleanup-media,rotate-media-key}.ts`.
- **Tests:** `packages/context-engine/src/secret-box.test.ts`, `data-url.test.ts`, `services/api/src/legacy-media.test.ts`,
  `services/api/test/integration/{media,media-ops,backfill-media,rotate-key,multi-key,m15b-legacy-media}.test.ts`.
- **Verificar:** `pnpm test:integration` (suites `media*`, `rotate-key`, `multi-key`).

### 11. Autenticación, sesiones, emparejamiento de la extensión y rate limit
- **Archivos:** `services/api/src/routes-auth.ts`, `services/api/src/auth/{plugin,sessions,passwords,rate-limit}.ts`,
  `packages/schema/src/auth.ts`, web `apps/web/app/{login,reset,settings}/`, `apps/web/app/api/pairing/route.ts`,
  `apps/web/middleware.ts`, `apps/extension/entrypoints/sidepanel/Connect.tsx`.
- **Tests:** `services/api/src/auth/passwords.test.ts`, `services/api/src/auth/rate-limit.test.ts`,
  `services/api/test/integration/{auth,auth-hardening,password-reset,security,isolation}.test.ts`.
- **Verificar:** `pnpm test:integration` (suites `auth*`, `password-reset`, `security`).

### 12. Cuenta del usuario: export completo y borrado completo
- **Archivos:** `services/api/src/routes-account.ts` (`/v1/export/account`, `/v1/auth/account/delete`),
  `services/api/src/routes-m3.ts` (`/v1/export`), web `apps/web/app/export/`.
- **Tests:** `services/api/test/integration/account-lifecycle.test.ts`, `m3.test.ts`.
- **Verificar:** `pnpm test:integration` (suite `account-lifecycle`).
- **Borrado en cascada de una captura o proyecto:** además de las filas que caen por FK, borra tareas y
  acciones derivadas y las entidades que se quedan sin menciones (nombres sacados del texto capturado),
  incluidas las huérfanas que dejaron borrados anteriores. Con `?delete_moments=true` alcanza también las
  tareas y acciones de esas capturas colgadas de otro proyecto. Código: `services/api/src/orphan-entities.ts`,
  `routes-m3.ts`, `routes-m4.ts`; el worker (`enrich.ts`) escribe entidad y mención en una sola sentencia
  condicionada a que la captura siga existiendo, y el embedding con la misma condición (no tiene FK). El borrado
  bloquea la captura (y el proyecto) antes de tocar nada, así que lo que llega a la vez también cae. Test: `services/api/test/integration/delete-cascade.test.ts`.

### 13. Alpha: feedback, eventos de producto, auditoría y analítica
- **Hábito en la semana 4 (ROADMAP Horizonte 2):** `ops:report` incluye `habit_week4` sobre la cohorte
  registrada hace ≥28 días, mirando los días [21, 28) desde el alta de cada usuario: `captures_per_user`
  (> 3; quien dejó de capturar cuenta como 0, a diferencia de `alpha_bar.captures_per_user_per_week`,
  que promedia una ventana móvil solo entre activos) y `median_return_days` (> 3 días distintos con una
  captura o una invocación de la extensión; MVP_SCOPE Tesis 1). `kill_signal` marca mediana < 1,5
  (MVP_SCOPE §9). No depende de `--days`; excluye cuentas sintéticas salvo `--include-synthetic`. Con
  `NOVA_ANALYTICS=off` solo quedan los días con captura. Quien perdió eventos de su semana 4 por
  `ops:maintenance --apply --prune-events-days=N` sale de `median_return_days` y de `kill_signal`
  (`detail.return_users` es la muestra que queda). Solo cuentas y medias. Código:
  `services/api/src/ops/habit-week4.ts`. Tests: `services/api/src/ops/habit-week4.test.ts`,
  `services/api/test/integration/habit-week4.test.ts`.
- **Recuperación (prueba de falsación, THEORY §6):** cada búsqueda **con texto** en
  `/v1/memory/search` registra en `moment_retrievals` (migración 0020) qué capturas devolvió:
  una fila por captura con `search_hits` y `best_rank`. Los listados sin texto no cuentan (es
  navegar, no recordar). Sin texto de la consulta ni contenido; respeta `NOVA_ANALYTICS=off`;
  sale en el export de cuenta y se borra con la captura y con la cuenta. "Devuelta" no es
  "usada": eso lo mide la apertura (abajo). Test:
  `services/api/test/integration/moment-retrievals.test.ts`.
- **Apertura (prueba de falsación, THEORY §6):** la vista de detalle (`/moments/[id]`) llama a
  `POST /v1/context/moments/:id/opens` con `source: "search" | "browse"`; los resultados de una
  búsqueda con texto enlazan con `?from=search`. `moment_opens` (migración 0022) guarda una fila
  por captura: `first_opened_at`, `last_opened_at` y `search_opened_at` (la primera apertura desde
  una búsqueda; una apertura posterior desde el timeline no la borra). Sin contador: la página se
  vuelve a renderizar tras cada edición. 204 también con `NOVA_ANALYTICS=off`; 404 para capturas
  ajenas en ambos casos. Sale en el export y se borra con la captura y con la cuenta. Código:
  `services/api/src/routes-moment-opens.ts`, `Analytics.trackOpen`. Test:
  `services/api/test/integration/moment-opens.test.ts`.
- **Calidad del ASR (riesgo de ROADMAP Horizonte 2):** la extensión envía en cada captura
  `intent_input` (`packages/schema/src/intent-input.ts`): clips de voz, caracteres que dio el ASR
  y distancia de Levenshtein entre ese texto y la instrucción enviada. Solo números, nunca texto.
  El servidor mide la longitud final **antes** de la redacción, descarta informes incoherentes
  sin fallar la captura y lo guarda en `moment_intent_inputs` (migración 0021); respeta
  `NOVA_ANALYTICS=off`, sale en el export y se borra con la captura y con la cuenta. `ops:report`
  publica `asr_quality` (fallos y transcripciones vacías, cuota de voz, p50/p75 de corrección,
  descartadas). Sin umbral: el roadmap no lo da. Código: `services/api/src/ops/asr-quality.ts`.
  Tests: `packages/schema/src/intent-input.test.ts`, `services/api/src/ops/asr-quality.test.ts`,
  `services/api/test/integration/asr-quality.test.ts`.
- **Archivos:** `services/api/src/routes-feedback.ts`, `routes-m4.ts` (`/v1/events`, `/v1/audit`),
  `services/api/src/analytics.ts`, `packages/schema/src/feedback.ts`, web `apps/web/app/audit/`.
- **Tests:** `services/api/test/integration/{alpha-feedback,alpha-ops,alpha-blockers,m4}.test.ts`.
- **Verificar:** `pnpm test:integration` (suites `alpha-*`).
- **Alpha bar — Tesis 1 (ROADMAP Horizonte 2):** `ops:report` incluye `alpha_bar` con las seis métricas
  del roadmap y su estado (`pass` / `fail` / `insufficient_data`, este último con menos de
  5 de muestra): usuarios activos (≥25), capturas/usuario/semana (>3), capturas vinculadas a un
  proyecto **distinto del Inbox** (>40 %), p75 captura→acción confirmada (<30 s, medido en servidor:
  no incluye el tiempo del cliente antes de llegar a la API), retención en semana 4 (>50 %) y
  usuarios que se quejan cuando se rompe (≥5, `complaining_users`): usuarios distintos que enviaron
  feedback de rotura (`BREAKAGE_FEEDBACK_CATEGORIES`: `bug`, `capture_failure`, `search_failure`,
  `live_failure`, `notion_failure`; no `feature`, `ux` ni `privacy`) en la ventana. Es un proxy:
  sube con el compromiso y también con los bugs. El detalle `complaining_users_active` dice cuántos
  de ellos capturaron en la ventana (queja sin uso = abandono, no apego).
  Añade la prueba de falsación de la teoría (`intent_split`): para capturas con y sin intención
  hablada, tasa de acción, de vínculo (sin Inbox) y de recuperación (alguna búsqueda con texto la
  devolvió en el top 10, `RETRIEVAL_TOP_K`; ver `moment_retrievals` arriba), de apertura
  (`open_rate`) y de apertura desde una búsqueda (`search_open_rate`: recuperada y luego usada;
  ver `moment_opens` arriba). Excluye cuentas sintéticas (`*@alpha.local`, `*@nova-validate.invalid`, `dev@nova.local`)
  salvo `--include-synthetic`. Solo cuentas y ratios, sin contenido. Código:
  `services/api/src/ops/alpha-bar.ts`. Tests: `services/api/src/ops/alpha-bar.test.ts`,
  `services/api/test/integration/alpha-bar.test.ts`.
- **Live bar — Tesis 2 (MVP_SCOPE §1):** `ops:report` incluye `live_bar` con las tres
  métricas de Modo Vivo: `live_save_rate` (> 40 %; sesiones con ≥1 momento guardado, distinguidas
  por `payload.live_session.started_at`, entre `live_session_started`), `live_user_groundedness`
  (> 80 %; 👍 entre las respuestas valoradas por el usuario) y `live_answer_latency_p50_seconds` (< 4 s; mediana
  de `latency_ms` en `live_question_asked`). Las respuestas sin valorar no
  cuentan: hay que leer la segunda junto a `detail.live_answers_rated`. La autoevaluación del LLM pasa a
  `proxy.live_grounding_rate` (`grounding_note: "model_self_assessment"`), informativa y fuera del `verdict`. La
  latencia se mide en la API desde que llegan las cabeceras: incluye la subida del cuerpo (los
  frames), pero no la captura en el cliente ni el resto de la red, así que es una cota inferior
  (`latency_note: "server_side_lower_bound"`); los eventos anteriores a la instrumentación no
  cuentan y, sin 5 respuestas medidas, el `verdict` no puede ser `met`. Si `ops:maintenance --apply
  --prune-events-days=N` borró eventos dentro de la ventana, todo `live_bar` se mide desde ese corte
  (`measured_days` < `window_days`), para no contar guardados de sesiones ya borradas. Misma ventana y población
  que `alpha_bar` (sin cuentas sintéticas salvo `--include-synthetic`). Código: `services/api/src/ops/live-bar.ts`. Tests:
  `services/api/src/ops/live-bar.test.ts`, `services/api/test/integration/{alpha-bar,m3}.test.ts`.
- **Byte NUL en la query (`%00`) o en el cuerpo JSON (`\u0000`, también en claves y anidado):** cualquier
  ruta responde `400 invalid_request` (hooks en `services/api/src/app.ts`), porque Postgres no lo admite en
  texto ni en jsonb. Sin sesión, las rutas protegidas siguen dando 401. En el slug de un namespace es un 404,
  igual que un slug con un escape mal formado (`a%25`) o un id de hecho que no es UUID.
  Tests: `m4.test.ts` (auditoría), `m20-memory-fts.test.ts` (namespaces), `nul-body.test.ts` (cuerpo).

- **Emoji cortado en el cuerpo JSON:** un surrogate suelto (la extensión corta el texto a longitud fija) se
  repara a U+FFFD en vez de dar un 500 y perder la captura (`services/api/src/well-formed-json.ts`).
  Tests: `well-formed-json.test.ts`, `lone-surrogate-body.test.ts`.
- **Onboarding (ROADMAP Horizonte 2, "primera captura en menos de 5 minutos"):** `ops:report`
  incluye `onboarding`, aparte del `alpha_bar` (es un entregable, no una métrica del alpha bar,
  y no cambia su veredicto). Mide en servidor los segundos de `users.created_at` a la primera
  captura (incluye instalar la extensión, emparejar y dar consentimiento); la primera captura sale
  de `context_moments` o del `audit_log` `capture` del servidor, así que borrar ese momento después
  no la reescribe. Cohorte: altas de la
  ventana con al menos 300 s de antigüedad; quien no ha capturado cuenta como "más lento que
  todos", así que el p75 sale `null` y falla si cae en alguien que nunca capturó. Objetivo: p75
  < 300 s; `insufficient_data` con menos de 5 altas. Detalle: capturaron, nunca capturaron,
  dentro del objetivo y p50. Mismas exclusiones sintéticas que el alpha bar. Código:
  `services/api/src/ops/onboarding.ts`. Tests: `services/api/src/ops/onboarding.test.ts`,
  `services/api/test/integration/onboarding.test.ts`.
- **Acciones conservadas (tesis 1, MVP_SCOPE §1 y línea de muerte §9):** `alpha_bar.kept_actions`
  es la fracción de capturas con al menos 7 días de antigüedad que produjeron una acción
  confirmada dentro de esos 7 días y no rechazada. Objetivo `> 0.6` (`pass`); por debajo de
  `0.4` la señal es `kill`; en medio, `watch`. Con menos de 5 capturas maduras,
  `insufficient_data`. No depende de la ventana `--days` y **no entra en `verdict`** (ese
  sigue siendo las seis barras del ROADMAP). No hay API para borrar una tarea: una tarea
  Tier-0 que el usuario deja de mirar cuenta como conservada; borrar la captura la saca de
  la cohorte. Como Nova inserta la tarea Tier-0 en `done` al capturar, esas capturas cuentan
  como conservadas desde el segundo cero: `auto_only_captures` las cuenta y
  `user_confirmed_rate` es la tasa con solo acciones que el usuario aprobó (`approved_at`).
  Leer las dos antes de decidir sobre la línea de muerte. Solo cuentas y ratios.

### 14. Operación: health, readiness, estado, preflight, smoke, mantenimiento, heartbeat
- **Archivos:** `services/api/src/app.ts` (`/healthz`, `/readyz`), `routes-ops.ts` (`/v1/ops/status`),
  `services/api/src/ops/{preflight,smoke,maintenance,report}.ts`, `services/api/src/env.ts`,
  `services/worker/src/heartbeat.ts`, web `apps/web/app/status/`.
- **Tests:** `services/api/src/routes-ops.test.ts`, `services/api/src/env.test.ts`,
  `services/api/test/integration/{ops,smoke,m18a4-smoke-cleanup}.test.ts`,
  `services/worker/test/integration/heartbeat.test.ts`.
- **Verificar:** `pnpm --filter @nova/api ops:preflight` y `ops:smoke` contra el entorno local.

### 15. Backup cifrado, restauración guardada y recuperación S3
- **Archivos:** `scripts/backup.sh`, `scripts/restore.sh`, `services/api/src/backup/*`
  (`crypto`, `manifest`, `sealed-backup-s3`, `media-s3`, `target`, `sanitize`, `run-*`).
- **Tests:** `services/api/src/backup/*.test.ts`, `services/api/test/integration/{m15b-backup-cli,m15c-seal-guard,m16-restore-guard,m18-media-recovery-s3,m18a-backup-sh,m18a2-sealed-backup-s3,m18a3-recovery-e2e,m18a3-restore-guard,m18a3-unseal-file}.test.ts`,
  `tools/validation-gate/test/m18a-recovery-s3.test.ts`.
- **Verificar:** `pnpm validate:recovery` (local, con S3 de prueba según `ci.yml`).

### 16. Gate de validación y despliegue
- **Archivos:** `tools/validation-gate/src/` (`cli.ts`, `runner.ts`, `checks/`, `outcome.ts`, `evidence.ts`,
  `sanitization.ts`, `recovery-remote.ts`, `report/`), `infra/deploy/*`, `infra/DEPLOY.md`.
- **Tests:** `tools/validation-gate/test/*.test.ts`.
- **Verificar:** `pnpm --filter @nova/validation-gate test`; `pnpm validate:pr`.

### 17. Web (cliente de referencia)
- **Archivos:** `apps/web/app/` (inicio con filtro y vínculo de proyecto, proyectos con alta,
  tareas, aprobaciones, auditoría, ajustes, estado, export, login).
- **Detalle de una captura:** `apps/web/app/moments/[id]/page.tsx` (enlazada desde el inicio y
  desde cada proyecto): captura completa, texto de la página, intención, enriquecimiento y su
  historial de versiones (M10) con "Use this version", más vincular y borrar. El historial
  (`GET /v1/context/moments/:id/enrichment/versions`) devuelve `current_version`: la versión más
  alta cuyo resumen y jsonb coinciden con los actuales (null si ninguna); contrato
  `enrichmentVersionsResponseSchema` en `packages/schema/src/enrichment.ts`.
- **Tests:** sin tests propios de la UI; el contrato que usa está en `moment-link-filter.test.ts`,
  `project-write.test.ts`, `packages/schema/src/enrichment-versions.test.ts` y
  `services/api/test/integration/enrichment-history.test.ts`. El resto, `pnpm build`/`pnpm typecheck`.
- **Verificar:** `pnpm --filter @nova/web dev` → abrir `http://localhost:3000`.
- **Primeros pasos (ROADMAP Horizonte 2, «first capture in under 5 minutes»):** hasta la primera
  captura, el timeline vacío es un checklist de tres pasos (`apps/web/app/components/GetStarted.tsx`):
  cuenta creada, extensión conectada y primera captura. Enseña el código de emparejamiento ahí mismo
  (el de Settings) y se actualiza solo cada 5 s y al volver a la pestaña (`AutoRefresh.tsx`; para a
  los 20 min y con la pestaña oculta). El estado sale de `GET /v1/onboarding`
  (`services/api/src/{routes-onboarding,onboarding-status}.ts`, contrato en
  `packages/schema/src/onboarding.ts`): solo estados y fechas, sin escribir eventos ni auditoría.
  «Extensión conectada» es una sesión de extensión viva ahora (revocada o caducada antes de capturar
  = pendiente otra vez); «primera captura» es haber capturado alguna vez, también en Modo Vivo y
  aunque luego se borre (lo recuerda el evento `capture` de la auditoría), así que el checklist no
  vuelve. Con `NOVA_PUBLIC_API_URL` en la web, el paso de emparejar enseña la URL de la API que
  hay que poner en la extensión; sin ella no enseña ninguna. Una API sin la ruta deja el mensaje
  de timeline vacío de siempre. No mide el tiempo: eso es `ops:report`.
  Tests: `packages/schema/src/onboarding.test.ts`, `services/api/src/onboarding-status.test.ts`,
  `services/api/test/integration/onboarding-status.test.ts`. El checklist no tiene tests propios de UI.

### 18. Revisión semanal (ROADMAP Horizonte 2: "weekly-review surface")
- **Qué:** `GET /v1/review/weekly` y la página web `/review`. Mitiga el riesgo "capturan pero
  nunca vuelven". Ventana móvil de 7 días (no semana de calendario). Devuelve recuentos de la
  semana (vinculadas = proyecto distinto de Inbox, como el alpha bar), reparto por proyecto,
  `needs_project` (sin proyecto o en Inbox, se vinculan desde la página), `resurface` (capturas
  de las 4 semanas previas que ninguna búsqueda con texto devolvió en el top 10,
  `RETRIEVAL_TOP_K`), tareas abiertas y aprobaciones pendientes. Registra `weekly_review_opened`
  solo con recuentos. Con `NOVA_ANALYTICS=off` no hay `moment_retrievals`: `resurface_available`
  va a `false` y `resurface` vacío, en vez de dar todo por olvidado.
- **Neutral con la falsación (THEORY §6):** `resurface` ordena por recencia, sin priorizar
  capturas con intención, y la web no enlaza a una búsqueda (registraría recuperaciones que
  provoca la propia página).
- **Archivos:** `services/api/src/{routes-review.ts,review/weekly.ts}`,
  `packages/schema/src/weekly-review.ts`, `apps/web/app/review/page.tsx`.
- **Tests:** `packages/schema/src/weekly-review.test.ts`,
  `services/api/test/integration/weekly-review.test.ts`. La página no tiene tests propios.
- **Verificar:** `pnpm --filter @nova/api exec vitest run --dir test weekly-review`.

## Mantener este mapa

- Al añadir una funcionalidad, ruta o suite nueva, actualiza su fila aquí en la misma PR.
- Si una funcionalidad no tiene tests, dilo explícitamente (como en §17) en vez de omitirla.
