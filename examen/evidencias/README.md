# Evidencia E1 — Variante A (VM)

Experimento ejecutado en la VM **`jeroky-arqweb-vm`** (Ubuntu 24.04.5 arm64, UTM, 4 GB) el **03/12/2026 (UTC)**, con el Jeroky real del laboratorio de Arquitectura. Usuario: `arqweb`. Todas las llamadas pasan por el gateway Nginx con TLS (`https://arqui.local`).

## Procedimiento

`bash examen/evidencias/e1-variante-a.sh medicion|falla`

1. **Datos en el monolito:** con `alumnos-e1.cjs`, ejecutado dentro de `cna-arqui-backend-1`, se completan **100 alumnos** usando la API real de Jeroky (`POST /api/students`, sin modificar el monolito). Después se editan 5 alumnos ese día (`PATCH /api/students/{id}`) con el apellido **"Editada Tres Diciembre"**.
2. Se espera a que la `seq` del event store deje de crecer y a que search-svc la haya aplicado (lag 0).
3. Se registra el `GET /v2/admin/search/digest` (**hash antes**) y la búsqueda por el dato editado.
4. **Se borra el volumen de search-svc** (`docker compose rm -sf search && docker volume rm cna-arqui_search_data`) y se levanta vacío. El digest queda `e3b0c442…` (0 documentos).
5. `POST /v2/admin/search/rebuild`, y se consulta `GET /v2/admin/search/rebuild/{id}` hasta `done`.
6. Se registran el **hash después**, la misma búsqueda y las métricas de `/metrics`.

En el **escenario de falla**, la reconstrucción se hace lenta a propósito (`compose.e1-lento.yml`: páginas de 10 eventos con 400 ms de pausa) para poder interrumpirla. Con `checkpoint_seq ≥ 30` se ejecuta **`docker kill -s SIGKILL cna-arqui-search-1`** y luego `docker start`. Mientras tanto, un bucle consulta `/v2/search` por el gateway cada 0,3 s y registra el código y el total de cada respuesta.

## Resultados medidos

| | Medición | Escenario de falla |
|---|---|---|
| Alumnos en el monolito | 100 | 100 |
| Eventos en el event store | 105 | 115 |
| `rebuild_id` | `3b4f62ce-3572-4f70-bc74-580f8872f5ac` | `ca579e03-f38e-4b18-a308-0c062c675bab` |
| Estado final | `done` | `done` |
| Eventos aplicados / omitidos | 105 / 0 | 115 / 0 |
| Duración (`duration_seconds`) | **0,052 s** (0,628 s de pared desde la terminal) | **8,453 s** (incluye el corte y el arranque del contenedor) |
| Reanudaciones (`resumes`) | 0 | **1**: retomada desde `checkpoint_seq=30` |
| Hash antes | `15f7c541174f94b4f1e15300ac4613db94cffa297d38fc7b330345490ec9331b` | `4a778b2e6897a2bb29ed9c449c27566c41290f9869e4e99d1a21c255c615d5d2` |
| Hash después | `15f7c541174f94b4f1e15300ac4613db94cffa297d38fc7b330345490ec9331b` | `4a778b2e6897a2bb29ed9c449c27566c41290f9869e4e99d1a21c255c615d5d2` |
| ¿Iguales? | **sí** | **sí** |
| Búsqueda del dato editado hoy (antes / después) | 5 / 5 | 15 / 15 (acumula las ediciones de las dos corridas) |
| `search_index_lag_events` al final | 0 | 0 |
| `search_rebuild_duration_seconds_count{status="done"}` | 1 | 1 (en el proceso reiniciado) |

**Búsquedas durante el escenario de falla:** 27 respuestas `503` con `Retry-After` (el índice anterior se había perdido y el contenedor estuvo caído) y 1 respuesta `200 total=15` (el índice completo). **Ninguna búsqueda devolvió resultados parciales.**

**Logs:** todas las líneas `rebuild_progress` y `rebuild_done` llevan `rebuild_id`. `rebuild_done` informa `resumes: 1`.

## Interpretación

- **Medición:** con 100 alumnos y 105 eventos, la reconstrucción desde el event store tarda unos 50 ms y deja un índice idéntico byte a byte al original (mismo SHA-256), sin consultar al monolito.
- **Falla:** matar search-svc a mitad de la reconstrucción no deja el índice a medias. Al volver, retoma desde el punto de control guardado en SQLite, termina `done` con el mismo hash, y mientras tanto las búsquedas reciben `503` con `Retry-After` y nunca datos incompletos.
- Una primera corrida del escenario de falla usó `docker restart`. Como Node (PID 1) ignora `SIGTERM`, Docker esperó a que terminara la reconstrucción y no se interrumpió (`resumes: 0`). Además, el hash "antes" se tomó antes de que el bridge viera todas las ediciones. Por eso se cambió a `SIGKILL` y a una espera de estabilidad del event store. La corrida válida es la documentada arriba.

## Archivos

| Archivo | Contenido |
|---|---|
| `EX-A-E1-medicion-1.png` … `-3.png` | Capturas de la medición con el prompt `arqweb@jeroky-arqweb-vm` |
| `EX-A-E1-falla-1.png` … `-4.png` | Capturas del escenario de falla |
| `EX-A-E1-medicion.txt`, `EX-A-E1-falla.txt` | Salida completa de cada ejecución |
| `EX-A-E1-medicion.json`, `EX-A-E1-falla.json` | Números de cada ejecución |
| `e1-variante-a.sh`, `alumnos-e1.cjs`, `compose.e1-lento.yml` | Scripts para repetir el experimento |
