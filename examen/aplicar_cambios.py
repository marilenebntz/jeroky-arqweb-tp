#!/usr/bin/env python3
"""Aplica los cambios de la Variante A a archivos existentes del TP II.

Cada cambio reemplaza un fragmento exacto que debe aparecer una sola vez.
Si un fragmento no aparece, el script se detiene sin modificar ese archivo.
Es idempotente: si el cambio ya está aplicado, lo informa y sigue.

Uso (desde la raíz del repositorio):  python3 examen/aplicar_cambios.py
"""
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

HEALTH_BRIDGE = (
    "    healthcheck:\n"
    "      <<: *http-health\n"
    "      test: [CMD, node, -e, \"fetch('http://127.0.0.1:3000/readyz',{signal:AbortSignal.timeout(3000)})"
    ".then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"]\n"
)

ADMIN_LOCATIONS_GATEWAY = """        # Variante A: event store (event-bridge) y administracion del indice.
        location = /v2/events {
            limit_req zone=admin_limit burst=20 nodelay;
            set $destination http://bridge:3000;
            proxy_pass $destination$request_uri;
        }

        location ^~ /v2/admin/search/ {
            limit_req zone=admin_limit burst=20 nodelay;
            set $destination http://search:3000;
            proxy_pass $destination$request_uri;
        }

        location /v2/ {
"""

ADMIN_LOCATIONS_VM = """        # Variante A: event store (event-bridge) y administracion del indice.
        location = /v2/events {
            limit_req zone=arqui_admin_limit burst=20 nodelay;
            proxy_pass http://127.0.0.1:3105;
        }

        location ^~ /v2/admin/search/ {
            limit_req zone=arqui_admin_limit burst=20 nodelay;
            proxy_pass http://127.0.0.1:3103;
        }

        location /v2/ {
"""

CHANGES = {
    "cna/infra/aislado/compose.yml": [
        (
            "  bridge:\n    build: ../../services/event-bridge\n    restart: unless-stopped\n",
            "  bridge:\n    build: ../../services/event-bridge\n    restart: unless-stopped\n"
            + HEALTH_BRIDGE
            + "    ports:\n      - '127.0.0.1:3105:3000'\n",
            "127.0.0.1:3105:3000",
        ),
        (
            "    environment: *broker-access\n    volumes:\n      - ../../contracts:/contracts:ro\n      - search_data:/data\n",
            "    environment:\n      <<: *broker-access\n      EVENT_STORE_URL: http://bridge:3000\n"
            "      REBUILD_PAGE_SIZE: '100'\n"
            "    volumes:\n      - ../../contracts:/contracts:ro\n      - search_data:/data\n",
            "EVENT_STORE_URL: http://bridge:3000",
        ),
    ],
    "cna/deploy/gateway/nginx.conf": [
        (
            "    limit_req_status 429;\n",
            "    limit_req_status 429;\n"
            "    limit_req_zone $binary_remote_addr zone=admin_limit:10m rate=20r/s;\n",
            "zone=admin_limit:10m",
        ),
        (
            "        location @unavailable {\n            default_type application/json;\n",
            "        location @unavailable {\n            default_type application/json;\n"
            "            add_header Retry-After 5 always;\n",
            "add_header Retry-After 5 always;",
        ),
        ("        location /v2/ {\n", ADMIN_LOCATIONS_GATEWAY, "location = /v2/events"),
    ],
    "cna/deploy/vm/arqui.nginx.conf": [
        (
            "    limit_req_status 429;\n",
            "    limit_req_status 429;\n"
            "    limit_req_zone $binary_remote_addr zone=arqui_admin_limit:10m rate=20r/s;\n",
            "zone=arqui_admin_limit:10m",
        ),
        (
            "        location @unavailable {\n            default_type application/json;\n",
            "        location @unavailable {\n            default_type application/json;\n"
            "            add_header Retry-After 5 always;\n",
            "add_header Retry-After 5 always;",
        ),
        ("        location /v2/ {\n", ADMIN_LOCATIONS_VM, "location = /v2/events"),
    ],
}


def main() -> int:
    errors = 0
    for relative, changes in CHANGES.items():
        path = ROOT / relative
        text = path.read_text(encoding="utf-8")
        original = text
        for anchor, replacement, marker in changes:
            if marker in text:
                print(f"= {relative}: ya aplicado ({marker})")
                continue
            count = text.count(anchor)
            if count != 1:
                print(f"! {relative}: el fragmento aparece {count} veces; no se modifica el archivo")
                errors += 1
                text = original
                break
            text = text.replace(anchor, replacement, 1)
            print(f"+ {relative}: {marker}")
        if text != original:
            path.write_text(text, encoding="utf-8")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
