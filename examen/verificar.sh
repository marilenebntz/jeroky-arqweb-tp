#!/usr/bin/env bash
# Levanta el entorno e2e de la Variante A, ejecuta T1–T4 (+R5) y escribe
# resultados/verificacion.json y los reportes JUnit. Sale con 0 solo si todas
# las pruebas pasan. No usa la VM ni secretos.
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
RES="$ROOT/resultados"
COMPOSE=(docker compose -f examen/e2e/compose.e2e.yml)
mkdir -p "$RES"
rm -f "$RES/e2e-requisitos.json" "$RES/e2e.xml" "$RES/verificacion.json"

cleanup() {
  "${COMPOSE[@]}" logs --no-color > "$RES/e2e-servicios.log" 2>&1 || true
  if [[ "${KEEP_E2E:-0}" != 1 ]]; then "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

# Certificado TLS de prueba para el gateway (no se versiona).
CERTS=cna/deploy/gateway/certs
mkdir -p "$CERTS"
if [[ ! -s "$CERTS/localhost.crt" ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=localhost" \
    -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
    -keyout "$CERTS/localhost.key" -out "$CERTS/localhost.crt" >/dev/null 2>&1
fi

"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
"${COMPOSE[@]}" up -d --wait rabbitmq monolito || exit 1
"${COMPOSE[@]}" exec -T rabbitmq rabbitmqctl import_definitions /etc/rabbitmq/definitions.json || exit 1
"${COMPOSE[@]}" up -d --build bridge search gateway || exit 1

NODE_EXTRA_CA_CERTS="$ROOT/$CERTS/localhost.crt" node --test --test-concurrency=1 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit --test-reporter-destination="$RES/e2e.xml" \
  examen/e2e/variante-a.e2e.test.cjs
status=$?

node examen/e2e/verificacion.cjs "$RES/e2e-requisitos.json" "$RES/verificacion.json"
exit $status
