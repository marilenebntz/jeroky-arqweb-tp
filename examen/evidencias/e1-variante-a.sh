#!/usr/bin/env bash
# Experimento E1 de la Variante A, en la VM.
#   bash examen/evidencias/e1-variante-a.sh medicion
#   bash examen/evidencias/e1-variante-a.sh falla
# Escribe examen/evidencias/EX-A-E1-<escenario>.json y .txt. Las capturas se
# toman de esta misma terminal, donde se ve el prompt usuario@hostname.
set -euo pipefail
ESCENARIO="${1:-}"
[[ "$ESCENARIO" == medicion || "$ESCENARIO" == falla ]] || { echo "Uso: $0 medicion|falla"; exit 1; }

REPO="$(cd "$(dirname "$0")/../.." && pwd)"; export EVID="$REPO/examen/evidencias"
EVID="$REPO/examen/evidencias"
cd "$REPO/cna/infra/aislado"
COMPOSE=(docker compose -p cna-arqui --env-file .env.local -f compose.yml -f ../../deploy/vm/compose.vm.yml)
GW=(curl -sk --resolve arqui.local:443:127.0.0.1)
GATEWAY=https://arqui.local
HOY="$(date +%F)"
# Apellido nuevo de los 5 editados hoy, solo con letras (Jeroky no acepta números).
EDITADO="$(python3 -c "
import datetime as d
t = d.date.today()
dias = 'Uno Dos Tres Cuatro Cinco Seis Siete Ocho Nueve Diez Once Doce Trece Catorce Quince Dieciseis Diecisiete Dieciocho Diecinueve Veinte Veintiuno Veintidos Veintitres Veinticuatro Veinticinco Veintiseis Veintisiete Veintiocho Veintinueve Treinta Treintayuno'.split()
meses = 'Enero Febrero Marzo Abril Mayo Junio Julio Agosto Setiembre Octubre Noviembre Diciembre'.split()
print('Editada', dias[t.day - 1], meses[t.month - 1])
")"
Q="${EDITADO// /%20}"
SALIDA="$EVID/EX-A-E1-$ESCENARIO.txt"
: > "$SALIDA"

paso() { printf '\n%s@%s$ %s\n' "$(whoami)" "$(hostname)" "$*" | tee -a "$SALIDA"; }
log() { printf '%s\n' "$*" | tee -a "$SALIDA"; }
jq_() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
alumnos() { "${COMPOSE[@]}" exec -T "$@" backend node - < "$EVID/alumnos-e1.cjs"; }
digest() { "${GW[@]}" "$GATEWAY/v2/admin/search/digest"; }
metrica() { curl -s http://127.0.0.1:3103/metrics | awk -v m="$1" '$1==m {print $2}'; }
store_seq() { curl -s 'http://127.0.0.1:3105/v2/events?after_seq=0&limit=1' | jq_ 'd["last_seq"]'; }

# Espera a que el bridge haya visto todas las ediciones (la seq del event store
# no cambia durante 4 s) y a que search-svc las haya aplicado.
esperar_sync() {
  local previo=-1 estables=0
  for _ in $(seq 1 180); do
    local s a
    s="$(store_seq)"; a="$(metrica search_index_last_applied_seq || echo 0)"
    if [[ -n "$s" && -n "$a" && "$a" -ge "$s" && "$s" == "$previo" ]]; then
      estables=$((estables + 1))
      if (( estables >= 4 )); then log "event store seq=$s estable, índice aplicado hasta $a (lag 0)"; return 0; fi
    else
      estables=0
    fi
    previo="$s"; sleep 1
  done
  log "No se sincronizó a tiempo"; return 1
}
esperar_search() {
  for _ in $(seq 1 90); do
    curl -sf http://127.0.0.1:3103/readyz >/dev/null && return 0; sleep 1
  done
  log "search-svc no quedó listo"; return 1
}
borrar_indice() {
  paso "docker compose rm -sf search && docker volume rm cna-arqui_search_data && docker compose up -d search"
  "${COMPOSE[@]}" rm -sf search 2>&1 | tee -a "$SALIDA"
  docker volume rm cna-arqui_search_data 2>&1 | tee -a "$SALIDA"
  "${COMPOSE[@]}" "$@" up -d search 2>&1 | tee -a "$SALIDA"
  esperar_search
  log "digest con el volumen nuevo: $(digest)"
}
esperar_rebuild() {
  local id="$1"
  for _ in $(seq 1 600); do
    local r st
    r="$("${GW[@]}" "$GATEWAY/v2/admin/search/rebuild/$id" || true)"
    st="$(printf '%s' "$r" | jq_ 'd["status"]' 2>/dev/null || true)"
    if [[ "$st" == done || "$st" == failed ]]; then printf '%s' "$r"; return 0; fi
    sleep 0.5
  done
  return 1
}

paso "Preparar al menos 100 alumnos en Jeroky (API real del monolito)"
TOTAL="$(alumnos -e ACCION=contar | jq_ 'd["total"]')"
log "alumnos actuales: $TOTAL"
if (( TOTAL < 100 )); then
  alumnos -e ACCION=crear -e CANTIDAD=$((100 - TOTAL)) | tee -a "$SALIDA"
fi
paso "Editar 5 alumnos hoy ($HOY): apellido \"$EDITADO\""
alumnos -e ACCION=editar -e CANTIDAD=5 -e "SUFIJO=$EDITADO" | tee -a "$SALIDA"
esperar_sync

paso "GET $GATEWAY/v2/admin/search/digest (antes)"
ANTES="$(digest)"; log "$ANTES"
HASH_ANTES="$(printf '%s' "$ANTES" | jq_ 'd["digest"]')"
paso "GET $GATEWAY/v2/search?q=$Q (antes)"
BUSQ_ANTES="$("${GW[@]}" "$GATEWAY/v2/search?q=$Q&limit=100" | jq_ 'd["total"]')"
log "resultados: $BUSQ_ANTES"

if [[ "$ESCENARIO" == medicion ]]; then
  borrar_indice
  paso "POST $GATEWAY/v2/admin/search/rebuild"
  INICIO=$(date +%s.%N)
  RID="$("${GW[@]}" -X POST "$GATEWAY/v2/admin/search/rebuild" | tee -a "$SALIDA" | jq_ 'd["rebuild_id"]')"
  FINAL="$(esperar_rebuild "$RID")"
  FIN=$(date +%s.%N)
  paso "GET $GATEWAY/v2/admin/search/rebuild/$RID"; log "$FINAL"
  PARED="$(python3 -c "print(round($FIN-$INICIO, 3))")"
  log "tiempo de pared medido desde la terminal: $PARED s"
else
  paso "Reconstrucción lenta a propósito (páginas de 10, pausa 400 ms) para interrumpirla"
  LENTO=(-f ../../../examen/evidencias/compose.e1-lento.yml)
  borrar_indice "${LENTO[@]}"
  RID="$("${GW[@]}" -X POST "$GATEWAY/v2/admin/search/rebuild" | tee -a "$SALIDA" | jq_ 'd["rebuild_id"]')"
  # Búsquedas por el gateway durante toda la prueba.
  ( while true; do
      code="$("${GW[@]}" -o /tmp/e1-busq.json -w '%{http_code}' "$GATEWAY/v2/search?q=$Q&limit=100" || echo 000)"
      if [[ "$code" == 200 ]]; then echo "200 total=$(jq_ 'd["total"]' < /tmp/e1-busq.json)"; else echo "$code"; fi
      sleep 0.3
    done ) > /tmp/e1-busquedas.log 2>&1 &
  BUSQ_PID=$!
  for _ in $(seq 1 120); do
    CP="$("${GW[@]}" "$GATEWAY/v2/admin/search/rebuild/$RID" | jq_ 'd["checkpoint_seq"]' 2>/dev/null || echo 0)"
    (( CP >= 30 )) && break; sleep 0.3
  done
  # SIGKILL: corte inmediato, como una caída real (docker restart esperaría a que termine).
  paso "docker kill -s SIGKILL cna-arqui-search-1 && docker start cna-arqui-search-1   # a mitad de la reconstrucción (checkpoint_seq=$CP)"
  docker kill -s SIGKILL cna-arqui-search-1 | tee -a "$SALIDA"
  sleep 2
  docker start cna-arqui-search-1 | tee -a "$SALIDA"
  FINAL="$(esperar_rebuild "$RID")"
  kill "$BUSQ_PID" 2>/dev/null || true
  paso "GET $GATEWAY/v2/admin/search/rebuild/$RID"; log "$FINAL"
  paso "Respuestas de /v2/search durante la prueba (código y total)"
  sort /tmp/e1-busquedas.log | uniq -c | tee -a "$SALIDA"
  paso "Logs de search-svc de la reconstrucción (cada línea con rebuild_id)"
  docker logs cna-arqui-search-1 2>&1 | grep '"message":"rebuild_' | tail -6 | tee -a "$SALIDA" || true
fi

paso "GET $GATEWAY/v2/admin/search/digest (después)"
DESPUES="$(digest)"; log "$DESPUES"
HASH_DESPUES="$(printf '%s' "$DESPUES" | jq_ 'd["digest"]')"
paso "GET $GATEWAY/v2/search?q=$Q (después)"
BUSQ_DESPUES="$("${GW[@]}" "$GATEWAY/v2/search?q=$Q&limit=100" | tee /tmp/e1-final.json | jq_ 'd["total"]')"
log "resultados: $BUSQ_DESPUES"; jq_ '", ".join(i["payload"]["name"] for i in d["items"])' < /tmp/e1-final.json | tee -a "$SALIDA"
paso "curl -s http://127.0.0.1:3103/metrics | grep -E 'search_index_lag_events|search_rebuild_duration_seconds_(sum|count)'"
curl -s http://127.0.0.1:3103/metrics | grep -E '^search_index_lag_events|^search_rebuild_duration_seconds_(sum|count)' | tee -a "$SALIDA"

IGUAL=no; [[ "$HASH_ANTES" == "$HASH_DESPUES" ]] && IGUAL=si
python3 - "$ESCENARIO" "$HOY" "$HASH_ANTES" "$HASH_DESPUES" "$IGUAL" "$BUSQ_ANTES" "$BUSQ_DESPUES" "$FINAL" <<'PYEOF' | tee -a "$SALIDA"
import json, os, socket, sys
esc, hoy, antes, despues, igual, ba, bd, final = sys.argv[1:]
r = json.loads(final)
out = {"escenario": esc, "fecha": hoy, "vm": socket.gethostname(), "rebuild_id": r["rebuild_id"],
       "estado": r["status"], "eventos_aplicados": r["events_applied"], "eventos_omitidos": r["events_skipped"],
       "reanudaciones": r["resumes"], "duracion_segundos": r["duration_seconds"],
       "hash_antes": antes, "hash_despues": despues, "hash_igual": igual == "si",
       "busqueda_editados_hoy": {"antes": int(ba), "despues": int(bd)}}
with open(os.environ["EVID"] + "/EX-A-E1-" + esc + ".json", "w") as f:
    f.write(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
print(json.dumps(out, indent=2, ensure_ascii=False))
PYEOF
log ""
log "Hash antes:   $HASH_ANTES"
log "Hash después: $HASH_DESPUES  -> iguales: $IGUAL"
if [[ "$ESCENARIO" == falla ]]; then
  paso "Volver a la configuración normal de search-svc"
  "${COMPOSE[@]}" up -d search 2>&1 | tee -a "$SALIDA"; esperar_search
fi
