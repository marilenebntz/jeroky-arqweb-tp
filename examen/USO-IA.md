# Uso de asistentes de IA

| Herramienta | Para qué se usó |
|---|---|
| Claude (Anthropic) | Analizar la consigna de la Variante A contra el código del TP II. Proponer el diseño (event store en event-bridge, proyección shadow con punto de control, seq por entidad). Redactar el código, las pruebas, los contratos, el ADR y los scripts del CI y del E1. |

## Cómo se verificó lo generado

1. **Pruebas unitarias y de contrato** (`make examen-test`): 23 pruebas que cubren R1–R5 y validan las respuestas reales contra el OpenAPI.
2. **Las pruebas fallan si se rompe el comportamiento:** se probaron mutaciones del código (quitar el control de eventos atrasados, el control de huecos, la proyección shadow o el merge de ediciones en vivo) y en cada caso al menos una prueba falló. La mutación del merge no se detectaba al principio, así que se agregó una prueba específica para ese caso.
3. **Ejecución real de los servicios:** event-bridge y search-svc se ejecutaron como procesos con el monolito simulado. Se interrumpió una reconstrucción con `kill -9` y se comprobó que se retoma, termina en `done` con el mismo hash y que mientras tanto `/v2/search` responde 503 con `Retry-After`.
4. **CI:** `make examen-e2e` corre T1–T4 de punta a punta con docker compose y el gateway TLS en GitHub Actions.
5. **VM:** el experimento E1 se ejecutó en la VM con la API real de Jeroky y datos propios (`examen/evidencias/EX-A-E1-*`).
6. Revisión propia del código, del ADR y de los contratos para comprobar que coinciden con lo implementado.
