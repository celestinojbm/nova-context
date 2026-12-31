# Demo M19 — arranque local

Demo **local** del bucle básico de Nova (captura con la extensión → momento redactado → búsqueda → acción aprobada → auditoría/exportar). Fuera de alcance: voz, Live Context Mode y Notion. Sin despliegue, sin servicios de pago, sin datos reales.

## Qué incluye

| Archivo | Qué es |
|---|---|
| `scripts/demo-up.sh` | Levanta Postgres + Redis (Docker local), migra, arranca API, worker, web y la página de demo, siembra la cuenta sintética y compila la extensión. Fuerza las claves cloud vacías y `NOVA_LIVE_QA=off`, `NOVA_CLOUD_ENRICHMENT=off`; enciende `NOVA_INTENT_ES=on` (instrucciones en español); se para si un `.env` local trae claves. |
| `scripts/demo-down.sh` | Para los procesos y los contenedores (conserva la BD). |
| `demo/page/index.html` | Página "Proyecto Atlas" con datos sensibles **falsos** (email `@example.com`, tarjeta de prueba `4242…`, teléfono `555`), en texto grande para que el OCR los detecte. Servida en `http://localhost:8080`. |
| `demo/seed.mjs` | Crea `demo@nova.local`, el proyecto `Atlas` y 3 momentos de texto sintéticos (2 vinculados a Atlas). Se niega a escribir en una API que no sea `localhost`. Idempotente. |

## Uso

```bash
scripts/demo-up.sh
# … demo …
scripts/demo-down.sh
```

Requisitos: Docker, Node ≥ 22, pnpm, python3, openssl, Chrome/Chromium.

**Ancho de ventana.** La pestaña capturada, **sin contar el panel lateral**, debe medir al menos 1280×600 px reales. Con menos, el momento se guarda sin imagen (la web dice *Screenshot blocked by strict redaction*), la extensión no avisa y el paso 3 no se puede enseñar. Con el panel abierto, una ventana de 1366 px de ancho no llega: usar una pantalla de 1920 px (o HiDPI) con la ventana maximizada.

## Guion (6 pasos, ver `docs/ROADMAP.md`)

1. Problema en una frase.
2. En `http://localhost:8080`, abrir el panel de la extensión, capturar y **escribir** la instrucción: *"Añade como tarea del proyecto Atlas: revisar el presupuesto de marketing antes del jueves"*. Pulsar Tab, comprobar que el proyecto sugerido es **Atlas** y guardar.
3. Web → línea de tiempo → abrir el momento: zonas sensibles tapadas y estado de redacción.
4. Buscar `presupuesto` → aparece; buscar `4242` o `ana.demo` → **no** aparece.
5. Tareas: la del paso 2 ya está, sin aprobación (crear una tarea propia es de riesgo 0). Para enseñar la aprobación, segunda captura en la misma página: *"Compara el presupuesto de marketing del proyecto Atlas con el trimestre anterior"* → Aprobaciones (aparece `Research: …`, la propone el worker en unos segundos) → aprobar → verla en Tareas.
6. Auditoría y Ajustes → exportar/borrar.

## Prueba automática

`services/api/test/integration/m19-demo-e2e.test.ts` recorre el guion (pasos 2 a 6) en cada CI, sin claves ni red externa: ejecuta `demo/seed.mjs` (dos veces), lee los `export NOVA_…` de `scripts/demo-up.sh` y el texto e instrucciones de `demo/page/index.html`, construye la petición con la misma función que la extensión, levanta la API por HTTP y el worker real sobre Redis, y comprueba proyecto sugerido, tarea, zonas tapadas en los píxeles guardados, búsqueda, aprobación, auditoría, exportar y borrado.

```bash
pnpm build
DATABASE_URL=… REDIS_URL=… pnpm --filter @nova/api exec vitest run test/integration/m19-demo-e2e.test.ts
```

No cubre: Docker y el propio `demo-up.sh`, el navegador (extensión y web) ni Tesseract (el OCR es falso en esta prueba; el real lo cubre `ocr-e2e.test.ts`).

## Ensayo manual

31-dic-2026, VM Linux: `demo-up.sh` con Docker, Chromium con la extensión cargada y emparejada, y Tesseract real. Pasos 2 a 5 correctos y auditoría visible; exportar/borrar desde la web no se ensayó.

## Por verificar

- Ensayo cronometrado en la máquina en la que se va a presentar (el script tampoco corre con Docker en CI).
- Sin `NOVA_OCR_LANG_PATH`, Tesseract descarga los datos de idioma una vez desde su CDN público (gratis); para una demo sin red, vendorizarlos.
- Las reglas en español son deliberadamente simples: fuera de las frases del guion, probarlas antes de improvisar.
