# Uso de asistentes de IA

| Herramienta | Para qué se usó |
|---|---|
| Claude (Anthropic) | Analizar la consigna de la Variante A contra el código del TP II. Proponer el diseño (event store en event-bridge, proyección shadow con punto de control, seq por entidad). Redactar el código, las pruebas, los contratos, el ADR y los scripts del CI y del E1. |

Las decisiones de qué variante resolver, el despliegue en la VM, la ejecución del experimento E1, las capturas y los commits los hice yo. Todo lo generado se revisó y probó antes de entregarlo.

## Cómo se verificó lo generado

1. **Pruebas unitarias y de contrato** (`make examen-test`): 23 pruebas que cubren R1–R5 y validan las respuestas reales contra el OpenAPI. Las corrí también en la VM, dentro de un contenedor `node:22-alpine`.
2. **Las pruebas fallan si se rompe el comportamiento:** se probaron mutaciones del código (quitar el control de eventos atrasados, el control de huecos, la proyección shadow o el merge de ediciones en vivo). En cada caso al menos una prueba falló. La mutación del merge no se detectaba al principio, así que se agregó una prueba específica para ese caso.
3. **Ejecución real de los servicios:** event-bridge y search-svc se ejecutaron como procesos con el monolito simulado. Se interrumpió una reconstrucción con `kill -9` y se comprobó que se retoma, termina en `done` con el mismo hash y que mientras tanto `/v2/search` responde 503 con `Retry-After`.
4. **CI:** `make examen-e2e` corre T1–T4 de punta a punta con docker compose y el gateway TLS en GitHub Actions. Quedó en verde en la rama y en la etiqueta `examen-final`.
5. **Validación del compose y del gateway en la VM:** `docker compose config` sobre el compose modificado, `nginx -t` al instalar el sitio, y llamadas reales a `/v2/events` y `/v2/admin/search/digest` por `https://arqui.local`.

## Errores encontrados al probar en la VM y cómo se corrigieron

Al ejecutar lo generado en la VM aparecieron problemas que no se veían en el entorno donde se escribió el código. Se corrigieron antes de tomar la evidencia:

| Problema observado | Causa | Corrección |
|---|---|---|
| El script del E1 falló con `node: command not found` | La VM no tiene Node instalado; solo existe dentro de los contenedores | El script del E1 pasó a usar `python3`, que trae Ubuntu |
| Jeroky rechazó crear alumnos (`HTTP 400`) | Los nombres de prueba tenían números (`E1 Alumno 003`) | Nombres ficticios solo con letras y mensaje de error detallado en el script |
| Jeroky rechazó la edición (`El apellido debe tener entre 3 y 30 caracteres`) | El apellido "Bailarina del Tres de Diciembre" tenía 31 caracteres | Se acortó a "Editada Tres Diciembre" |
| La primera corrida del escenario de falla terminó con `resumes: 0` y hashes distintos | `docker restart` envía SIGTERM y Node (PID 1) lo ignora, así que la reconstrucción terminó antes del corte. Además, el hash "antes" se tomó antes de que el bridge viera todas las ediciones | Corte con `docker kill -s SIGKILL` y espera a que la seq del event store quede estable. La corrida válida terminó con `resumes: 1` y el mismo hash |
| `scp` desde la Mac a la VM daba timeout | La VM estaba en red puenteada y la Mac en otra red wifi | La VM pasó a red compartida de UTM (192.168.64.x) |

Estas correcciones están en el historial de la rama y en `examen/evidencias/README.md`.
