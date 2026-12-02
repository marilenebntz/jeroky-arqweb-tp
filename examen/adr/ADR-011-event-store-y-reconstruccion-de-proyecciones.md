# ADR-011: Event store y reconstrucción de proyecciones

- **Estado:** aceptada
- **Fecha:** 02/12/2026
- **Variante:** A (Primer Final ArqWeb 2026)
- **Relacionadas:** ADR-007 (RabbitMQ), ADR-009 (datos por servicio), ADR-010 (consistencia e idempotencia)

## Contexto

En el TP II, `search-svc` arma su índice (SQLite en el volumen `search_data`) a partir de los eventos `jeroky.entity.updated` y `jeroky.entity.deleted` que publica `event-bridge` en RabbitMQ. Si ese volumen se pierde, el índice queda vacío hasta que alguien vuelva a editar cada alumno en Jeroky. Hace falta poder reconstruirlo **sin consultar al monolito**.

## Por qué no alcanza con el broker

- RabbitMQ es una **cola, no un registro**: cuando `search-svc` confirma (`ack`) un mensaje, el broker lo borra. No hay forma de volver a leer lo ya consumido.
- Las colas no tienen orden global entre reintentos: un mensaje que pasa por `jeroky.search.retry` vuelve **después** de otros más nuevos (ADR-010). Sin un número de orden, un reintento puede pisar una edición posterior.
- Retener mensajes en RabbitMQ (colas sin consumir, *streams*) cambiaría la topología que ya usan `audit-svc` y `search-svc`, y agregaría un componente que el equipo no opera hoy.

## Decisión

1. **Dónde se guardan los eventos.** En el propio `event-bridge`, en la tabla `event_log` de su SQLite (`bridge_data`). Cada sobre se guarda **en la misma transacción** en que se agrega al outbox, con `seq INTEGER PRIMARY KEY AUTOINCREMENT`. Como el bridge es el único escritor y nunca borra filas, `seq` es creciente y **sin huecos** (un `ROLLBACK` también revierte el contador). El outbox se sigue vaciando al publicar; `event_log` no.
2. **Lectura.** `GET /v2/events?after_seq=&limit=` (máx. 500), paginado con `next_after_seq`, expuesto por el gateway.
3. **Orden en vivo.** La `seq` viaja en la cabecera AMQP `x-event-seq`. El sobre no cambia, así que `audit-svc` y el esquema `event-envelope` siguen igual.
4. **Consistencia en `search-svc` (R4).** Guarda la última `seq` aplicada **por entidad** (`entity_versions`, que se conserva también tras una baja). Descarta duplicados (`event_id` ya visto) y eventos atrasados (`seq` menor o igual a la guardada). Así el resultado es el mismo en cualquier orden de llegada.
5. **Reconstrucción (R2/R3).** `POST /v2/admin/search/rebuild` crea un `rebuild_id` y responde `202`. La reconstrucción corre dentro de `search-svc`, lee **solo** del event store y escribe en tablas *shadow* (`rb_documents`, `rb_versions`, `rb_processed`). Cada página se aplica junto con su **punto de control** (`checkpoint_seq`) en una misma transacción. Si `search-svc` se reinicia, al arrancar retoma desde ese punto. Al terminar, en **una sola transacción**: se incorporan las entidades que el consumidor en vivo actualizó con una `seq` más nueva, y la shadow reemplaza al índice vigente.
6. **Nunca un índice a medias.** Mientras reconstruye, `/v2/search` responde con el índice anterior. Si ese índice no está completo (por ejemplo, se perdió el volumen), responde `503` JSON con `Retry-After: 5`.
7. **Retención.** El event store **no se purga**: es la fuente de verdad para reconstruir. Con el volumen del laboratorio (cientos de eventos por día, menos de 1 KB cada uno), crece unos pocos MB por año. Si creciera, la alternativa sería compactar por entidad (dejar solo el último evento de cada una), y está registrada como limitación.
8. **Línea base.** Al activar el event store sobre un bridge que ya había observado alumnos, se emite una vez un evento por cada copia guardada en `snapshots`, con el mismo payload que habría producido el polling. Así el registro alcanza para reconstruir el índice completo.

## Alternativas descartadas

| Alternativa | Por qué se descartó |
|---|---|
| **Servicio `event-store` nuevo** que consuma una cola propia | La `seq` se asignaría al consumir, no al producir. Dos consumidores (search y event-store) podrían ver órdenes distintos, y no habría una seq confiable en el mensaje para descartar atrasados en vivo. Además suma un servicio más para la VM de 4 GB. |
| **RabbitMQ Streams** como registro | Habría que cambiar la topología y la forma de consumir de los servicios del TP II, y la VM tiene poca memoria. |
| **Reconstruir consultando a Jeroky** (`GET /api/students`) | La consigna lo prohíbe, y además solo daría el estado actual, no el historial: no permitiría verificar el hash del índice original. |
| **Bloquear las búsquedas (503) durante toda reconstrucción** | Sería más simple, pero deja sin búsqueda a los usuarios aunque el índice vigente esté completo. |

## Consecuencias

**Positivas**
- El índice se puede reconstruir sin Jeroky, y `GET /v2/admin/search/digest` permite comprobar que el resultado es idéntico.
- El orden por `seq` también protege el consumo en vivo frente a reintentos y redeliveries.
- La reconstrucción sobrevive a reinicios y no expone estados intermedios.

**Negativas**
- El event store vive en el mismo volumen que el bridge. **Si se pierde `bridge_data`, se pierde el historial** y solo quedaría reconstruir desde una nueva línea base. Hace falta respaldar ese volumen.
- El event store crece sin límite mientras no exista compactación.
- Durante la reconstrucción se escriben dos copias del índice, lo que duplica temporalmente el espacio de `search_data`.
- `/v2/events` y `/v2/admin/search/*` quedan publicados en el gateway **sin autenticación** (como el resto de `/v2` en el TP II). Solo tienen un límite de 20 req/s. En producción deberían protegerse.
- Los eventos publicados antes de esta versión no llevan `x-event-seq` y se aplican sin control de orden. Esto solo ocurre durante la transición.
