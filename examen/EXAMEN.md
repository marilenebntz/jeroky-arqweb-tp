# Primer Final — Examen Práctico Individual

| Dato | Valor |
|---|---|
| Estudiante | Hilda Almeida |
| Materia | Arquitectura WEB — Docente: Rodrigo Benítez |
| Variante | **A — Reconstrucción del Índice por Reproducción de Eventos** |
| Equipo de origen | Jeroky Soft (TP Integrador II) |
| Repositorio del equipo | https://github.com/marilenebntz/jeroky-arqweb-tp |
| Rama del TP II | `tp2-cloud-native` |
| Commit base | `981b76b24d637add3513b91db48ea84f518baef0` (último commit de `tp2-cloud-native` antes de T0, 24/11/2026) |
| Rama de entrega | `Primer-Final-CNA` |

## Qué se implementó

| Req. | Implementación | Dónde |
|---|---|---|
| **R1** | Event store append-only **en event-bridge** (tabla `event_log`, `seq` creciente y sin huecos, misma transacción que el outbox). `GET /v2/events?after_seq=&limit=` con `next_after_seq`, por el gateway. | `cna/services/event-bridge/{eventlog,storage,api,index}.js` |
| **R2** | `POST /v2/admin/search/rebuild` → `202` + `rebuild_id`; `GET /v2/admin/search/rebuild/{id}` → `running`/`done`/`failed`, eventos aplicados y duración. Lee solo del event store. | `cna/services/search-svc/{rebuild,storage,api}.js` |
| **R3** | La reconstrucción escribe en tablas *shadow* con punto de control por página. Si search-svc se reinicia, la retoma desde `checkpoint_seq` y reemplaza el índice en una sola transacción. `/v2/search` responde con el índice anterior, o con `503` + `Retry-After` si el anterior está incompleto. | `storage.js` (`applyRebuildPage`, `finishRebuild`), `index.js` (`resumePending`) |
| **R4** | Última `seq` por entidad (`entity_versions`, se conserva tras una baja). Descarta duplicados y atrasados. La `seq` viaja en la cabecera AMQP `x-event-seq`. `GET /v2/admin/search/digest` devuelve el SHA-256 del índice ordenado. | `storage.js` (`applyTo`, `digest`) |
| **R5** | Métricas `search_index_lag_events` y `search_rebuild_duration_seconds` (histograma) en `/metrics`. `rebuild_id` en cada línea de log de la reconstrucción. | `operational.js`, `rebuild.js` |

**Diseño:** [ADR-011](adr/ADR-011-event-store-y-reconstruccion-de-proyecciones.md) · [OpenAPI](contratos/variante-a.openapi.json) · [AsyncAPI](contratos/eventos.asyncapi.json) · [Secuencia con camino de error](diagramas/secuencia-reconstruccion.mmd)

## Cómo ejecutar

```bash
make examen-test     # unitarias y de contrato (sin red ni npm), JUnit en resultados/unit.xml
make examen-e2e      # docker compose + monolito simulado + T1–T4 y R5 por el gateway TLS
                     # -> resultados/e2e.xml y resultados/verificacion.json
```

El e2e (`examen/verificar.sh`) levanta RabbitMQ, el monolito simulado (`examen/stubs/monolito.cjs`, con la misma API que usa el bridge), event-bridge, search-svc y el gateway Nginx con un certificado de prueba. Las cantidades se pueden cambiar con `T1_EVENTS`, `T2_ALTAS`, `T2_EDICIONES`, `T2_BAJAS`, `REBUILD_PAGE_SIZE` y `REBUILD_PAGE_DELAY_MS`.

En la VM: `python3 examen/aplicar_cambios.py` agrega las rutas al gateway y al compose. Después, `docker compose … up -d --build bridge search` y `sudo bash cna/deploy/vm/instalar-sitio.sh --actualizar`. El experimento E1 se ejecuta con `bash examen/evidencias/e1-variante-a.sh medicion|falla`.

## Decisiones tomadas

- **Event store en event-bridge, no en un servicio nuevo:** la `seq` se asigna al producir el evento, no al consumirlo. Es la única forma de que el mensaje en vivo lleve el mismo orden que el registro (ver ADR-011).
- **`seq` en una cabecera AMQP** y no en el sobre: `event-envelope.schema.json` tiene `additionalProperties: false`, y así audit-svc no cambia.
- **Proyección shadow + punto de control** en vez de reconstruir sobre el índice vigente: nunca se expone un índice a medias y el reinicio continúa donde quedó.
- **Merge final por `seq`:** las ediciones que llegan en vivo durante la reconstrucción no se pierden. Al cerrar, gana la versión con `seq` más alta.
- **Línea base única:** al activar el event store sobre datos existentes, el bridge emite un evento por cada alumno ya observado, con el mismo payload que el polling.
- **Una reconstrucción a la vez:** un segundo `POST` mientras hay una en curso devuelve el mismo `rebuild_id`.

## Limitaciones conocidas

- El event store comparte volumen con el bridge (`bridge_data`): si se pierde ese volumen, se pierde el historial.
- No hay compactación ni purga del event store.
- Las rutas `/v2/events` y `/v2/admin/search/*` no tienen autenticación (como el resto de `/v2` del TP II). Solo tienen un límite de 20 req/s en el gateway.
- El gateway reemplaza el cuerpo del `503` de search-svc por su `503` genérico. Se agregó `Retry-After: 5` a esa respuesta del gateway.
- Los eventos publicados antes de esta versión no traen `x-event-seq` y se aplican sin control de orden.
- La duración informada incluye el tiempo en que search-svc estuvo caído si la reconstrucción se retomó.
- El monolito de la VM solo expone alumnos. El índice sigue indexando solo `student`, como en el TP II.

## Estado

| Requisito | Estado | Prueba |
|---|---|---|
| R1 | completo | T1 (e2e por gateway) + unitarias de event store y contrato |
| R2 | completo | T2 (e2e) + unitarias |
| R3 | completo | T3 (e2e con `SIGKILL`) + unitarias con reapertura de la base |
| R4 | completo | T4 (e2e: duplicado, atrasado, edición durante rebuild, doble rebuild) + unitarias |
| R5 | completo | prueba e2e de métricas y logs + unitarias |
