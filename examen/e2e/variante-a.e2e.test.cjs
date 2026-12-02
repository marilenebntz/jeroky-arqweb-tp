// Pruebas end-to-end T1–T4 (y R5) de la Variante A.
// Se ejecutan contra el entorno de examen/e2e/compose.e2e.yml. Las rutas de
// la API pasan por el gateway Nginx con TLS; /metrics y los logs se leen
// directo del contenedor, como haría Prometheus.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");

const ROOT = path.resolve(__dirname, "../..");
const GATEWAY = process.env.GATEWAY_URL || "https://localhost:3443";
const SEARCH = process.env.SEARCH_URL || "http://127.0.0.1:3103";
const BRIDGE = process.env.BRIDGE_URL || "http://127.0.0.1:3105";
const STUB = process.env.STUB_URL || "http://127.0.0.1:3001";
const COMPOSE = ["compose", "-f", path.join(__dirname, "compose.e2e.yml")];
const RESULTS = path.join(ROOT, "resultados", "e2e-requisitos.json");

// Cantidades parametrizables para correr con otros valores.
const N_T1 = Number(process.env.T1_EVENTS || 50);
const N_ALTAS = Number(process.env.T2_ALTAS || 120);
const N_EDICIONES = Number(process.env.T2_EDICIONES || 60);
const N_BAJAS = Number(process.env.T2_BAJAS || 20);
const TOTAL_T2 = N_ALTAS + N_EDICIONES + N_BAJAS; // 200 por defecto

const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = {};
function record(id, ok, detalle) {
  results[id] = { id, resultado: ok ? "pasa" : "falla", detalle };
  fs.mkdirSync(path.dirname(RESULTS), { recursive: true });
  fs.writeFileSync(RESULTS, JSON.stringify(Object.values(results), null, 2));
}

function docker(args, options = {}) {
  return execFileSync("docker", [...COMPOSE, ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...options });
}

async function json(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: response.status, headers: response.headers, body, text };
}

async function waitFor(label, fn, timeoutMs = 90000, everyMs = 300) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) { last = error.message; }
    await sleep(everyMs);
  }
  throw new Error(`Tiempo agotado esperando: ${label} (último: ${JSON.stringify(last)})`);
}

function student(i, first = "Alumno", status = "active") {
  return { id: i, firstName: first, lastName: String(i).padStart(3, "0"), status };
}

let roster = [];
async function setStudents(list) {
  roster = list;
  const r = await json(STUB + "/__stub/students", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(list),
  });
  assert.equal(r.status, 200);
}

async function storeLastSeq() {
  return (await json(BRIDGE + "/v2/events?after_seq=0&limit=1")).body.last_seq;
}

async function metric(name) {
  const text = await (await fetch(SEARCH + "/metrics")).text();
  const line = text.split("\n").find(l => l.startsWith(name + " ") || l.startsWith(name + "{"));
  return line ? Number(line.split(" ").at(-1)) : null;
}

// Espera a que el bridge haya guardado `seq` eventos y search los haya aplicado.
async function waitSynced(seq) {
  await waitFor(`event store en seq ${seq}`, async () => (await storeLastSeq()) === seq);
  await waitFor(`search aplicó hasta seq ${seq}`, async () => (await metric("search_index_last_applied_seq")) >= seq);
}

async function digest() {
  const r = await json(GATEWAY + "/v2/admin/search/digest");
  assert.equal(r.status, 200, r.text);
  return r.body;
}

async function startRebuild() {
  const r = await json(GATEWAY + "/v2/admin/search/rebuild", { method: "POST" });
  assert.equal(r.status, 202, r.text);
  assert.ok(r.body.rebuild_id);
  return r.body.rebuild_id;
}

async function rebuildStatus(id) {
  return (await json(`${GATEWAY}/v2/admin/search/rebuild/${id}`)).body;
}

async function waitRebuild(id, timeoutMs = 120000) {
  return waitFor(`reconstrucción ${id} terminada`, async () => {
    // Mientras search-svc se reinicia el gateway responde 503: se sigue esperando.
    const s = await rebuildStatus(id);
    return s && (s.status === "done" || s.status === "failed") ? s : null;
  }, timeoutMs, 400);
}

// Publica un sobre directamente en el broker (simula una redelivery o un
// evento atrasado), usando amqplib dentro del contenedor del bridge.
function publishRaw(event, seq) {
  const script = `
    const amqp = require("amqplib");
    (async () => {
      const c = await amqp.connect({ hostname: "rabbitmq", username: process.env.RABBITMQ_DEFAULT_USER, password: process.env.RABBITMQ_DEFAULT_PASS });
      const ch = await c.createConfirmChannel();
      const e = JSON.parse(process.env.EVENTO);
      ch.publish("jeroky.events", e.type, Buffer.from(JSON.stringify(e)), {
        persistent: true, contentType: "application/json", messageId: e.event_id,
        headers: { "x-event-seq": Number(process.env.SEQ) } });
      await ch.waitForConfirms(); await c.close();
    })().catch(e => { console.error(e.message); process.exit(1); });`;
  docker(["exec", "-T", "-e", "NODE_PATH=/app/node_modules", "-e", `EVENTO=${JSON.stringify(event)}`,
    "-e", `SEQ=${seq}`, "bridge", "node", "-e", script]);
}

test.before(async () => {
  await waitFor("gateway", async () => (await json(GATEWAY + "/health")).status === 200, 120000);
  await waitFor("bridge listo", async () => (await json(BRIDGE + "/readyz")).status === 200, 120000);
  await waitFor("search listo", async () => (await json(SEARCH + "/readyz")).status === 200, 120000);
});

let digestOriginal;
const expectedEdited = () => roster.filter(s => s.firstName === "Editado" && s.status === "active").length;

test("T1 (R1): recorrer /v2/events con limit=7 sobre 50 eventos por el gateway", async () => {
  try {
    await setStudents(Array.from({ length: N_T1 }, (_, i) => student(i + 1)));
    await waitSynced(N_T1);
    const seqs = [];
    let after = 0;
    let pages = 0;
    for (;;) {
      const r = await json(`${GATEWAY}/v2/events?after_seq=${after}&limit=7`);
      assert.equal(r.status, 200, r.text);
      assert.ok(r.body.items.length <= 7);
      for (const item of r.body.items) {
        assert.equal(typeof item.event.event_id, "string");
        seqs.push(item.seq);
      }
      pages++;
      assert.equal(r.body.next_after_seq, r.body.items.length ? r.body.items.at(-1).seq : after);
      after = r.body.next_after_seq;
      if (!r.body.has_more) break;
      assert.ok(pages < 100, "paginación sin fin");
    }
    assert.deepEqual(seqs, Array.from({ length: N_T1 }, (_, i) => i + 1), "faltan o se repiten secuencias");
    const bad = await json(`${GATEWAY}/v2/events?after_seq=-1&limit=7`);
    assert.equal(bad.status, 400);
    record("R1", true, `${N_T1} eventos recorridos en ${pages} páginas de 7 por el gateway: seq 1..${N_T1} sin huecos ni repeticiones`);
  } catch (error) {
    record("R1", false, error.message);
    throw error;
  }
});

test("T2 (R2): 200 eventos, borrar el índice, reconstruir y obtener el mismo hash", async () => {
  try {
    // Completar 200 eventos: altas, ediciones y bajas.
    const list = Array.from({ length: N_ALTAS }, (_, i) => student(i + 1));
    await setStudents(list);
    await waitSynced(N_ALTAS);
    for (let i = 0; i < N_EDICIONES; i++) list[i] = student(i + 1, "Editado");
    await setStudents([...list]);
    await waitSynced(N_ALTAS + N_EDICIONES);
    for (let i = 0; i < N_BAJAS; i++) list[N_EDICIONES + i] = student(N_EDICIONES + i + 1, "Alumno", "inactive");
    await setStudents([...list]);
    await waitSynced(TOTAL_T2);

    digestOriginal = await digest();
    assert.equal(digestOriginal.documents, N_ALTAS - N_BAJAS);

    // Borrar el índice: se elimina el volumen de search-svc.
    docker(["rm", "-s", "-f", "search"]);
    execFileSync("docker", ["volume", "rm", "examen-a_search_data"]);
    docker(["up", "-d", "search"]);
    await waitFor("search listo tras borrar el volumen", async () => (await json(SEARCH + "/readyz")).status === 200);
    const empty = await digest();
    assert.equal(empty.documents, 0, "el índice debía quedar vacío");
    assert.notEqual(empty.digest, digestOriginal.digest);

    const id = await startRebuild();
    const running = await rebuildStatus(id);
    assert.ok(["running", "done"].includes(running.status));
    const done = await waitRebuild(id);
    assert.equal(done.status, "done", JSON.stringify(done));
    assert.equal(done.events_applied + done.events_skipped, TOTAL_T2);
    assert.equal(typeof done.duration_seconds, "number");
    const after = await digest();
    assert.equal(after.digest, digestOriginal.digest, "el hash reconstruido no coincide");
    record("R2", true, `rebuild ${id}: done, ${done.events_applied} eventos aplicados (${done.events_skipped} omitidos) en ${done.duration_seconds} s; sha256 ${after.digest.slice(0, 16)}… igual al original`);
  } catch (error) {
    record("R2", false, error.message);
    throw error;
  }
});

test("T3 (R3): reiniciar search-svc durante la reconstrucción", async () => {
  try {
    const expected = expectedEdited();
    let stop = false;
    let partial = 0, full = 0, unavailable = 0, connectionErrors = 0;
    const observed = [];
    const watcher = (async () => {
      while (!stop) {
        try {
          const r = await json(`${SEARCH}/v2/search?q=Editado&limit=100`);
          if (r.status === 200) {
            if (r.body.total === expected) full++;
            else { partial++; observed.push(r.body.total); }
          } else if (r.status === 503 && r.headers.get("retry-after") && r.body?.error) unavailable++;
          else { partial++; observed.push(`HTTP ${r.status}`); }
        } catch { connectionErrors++; }
        await sleep(80);
      }
    })();

    const id = await startRebuild();
    await waitFor("reconstrucción a mitad de camino", async () => {
      const s = await rebuildStatus(id);
      return s.status === "running" && s.checkpoint_seq >= Math.floor(TOTAL_T2 / 4) ? s : null;
    }, 60000, 100);
    docker(["kill", "-s", "SIGKILL", "search"]);
    docker(["up", "-d", "search"]);
    const done = await waitRebuild(id);
    stop = true;
    await watcher;

    assert.equal(done.status, "done", JSON.stringify(done));
    assert.ok(done.resumes >= 1, "no registró la reanudación");
    const after = await digest();
    assert.equal(after.digest, digestOriginal.digest, "hash incorrecto tras reanudar");
    assert.equal(partial, 0, `búsquedas con resultados parciales: ${observed.join(", ")}`);
    assert.ok(full > 0);
    record("R3", true, `rebuild ${id} interrumpido con SIGKILL y retomado (resumes=${done.resumes}); terminó done con el mismo hash. Búsquedas: ${full} completas, ${unavailable} 503 con Retry-After, ${connectionErrors} sin conexión durante el reinicio, 0 parciales`);
  } catch (error) {
    record("R3", false, error.message);
    throw error;
  }
});

test("T4 (R4): duplicado y atrasado no cambian el índice; edición durante la reconstrucción queda nueva", async () => {
  try {
    // Eventos del alumno 1 en el event store: el alta (más vieja) y la edición.
    const events = [];
    let after = 0;
    for (;;) {
      const r = await json(`${BRIDGE}/v2/events?after_seq=${after}&limit=500`);
      events.push(...r.body.items);
      after = r.body.next_after_seq;
      if (!r.body.has_more) break;
    }
    const ofOne = events.filter(i => i.event.payload.entity_id === "1");
    const oldest = ofOne[0];
    const latest = ofOne.at(-1);
    assert.ok(latest.seq > oldest.seq);

    const before = await digest();
    const dupBefore = await metric('search_events_total{result="duplicate"}');
    const staleBefore = await metric('search_events_total{result="stale"}');

    publishRaw(latest.event, latest.seq); // duplicado (mismo event_id y seq)
    const stale = { ...latest.event, event_id: randomUUID(), payload: { ...latest.event.payload, name: "Atrasado T4" } };
    publishRaw(stale, oldest.seq); // atrasado (seq vieja, contenido distinto)
    await waitFor("search procesó duplicado y atrasado", async () =>
      (await metric('search_events_total{result="duplicate"}')) > dupBefore &&
      (await metric('search_events_total{result="stale"}')) > staleBefore);
    const unchanged = await digest();
    assert.equal(unchanged.digest, before.digest, "el duplicado o el atrasado cambiaron el índice");
    const atrasado = await json(`${GATEWAY}/v2/search?q=Atrasado%20T4`);
    assert.equal(atrasado.body.total, 0);

    // Edición publicada durante una reconstrucción.
    const id = await startRebuild();
    await waitFor("reconstrucción en curso", async () => {
      const s = await rebuildStatus(id);
      return s.status === "running" && s.checkpoint_seq >= 20 ? s : null;
    }, 60000, 100);
    const seqBefore = await storeLastSeq();
    const list = roster.map(s => s.id === 2 ? student(2, "Durante") : s);
    await setStudents(list);
    await waitFor("edición guardada en el event store", async () => (await storeLastSeq()) > seqBefore);
    const midway = await rebuildStatus(id);
    const done = await waitRebuild(id);
    assert.equal(done.status, "done");
    const found = await json(`${GATEWAY}/v2/search?q=Durante%20002`);
    assert.equal(found.body.total, 1, "la edición durante la reconstrucción no quedó");
    assert.equal(found.body.items[0].payload.name, "Durante 002");
    const afterEdit = await digest();

    // Reconstruir otra vez da el mismo hash.
    const again = await waitRebuild(await startRebuild());
    assert.equal(again.status, "done");
    assert.equal((await digest()).digest, afterEdit.digest);
    record("R4", true, `duplicado (seq ${latest.seq}) y atrasado (seq ${oldest.seq}) descartados sin cambiar el hash; edición publicada con el rebuild en ${midway.status} (checkpoint ${midway.checkpoint_seq}) quedó en su versión nueva; reconstruir dos veces da el mismo hash`);
  } catch (error) {
    record("R4", false, error.message);
    throw error;
  }
});

test("R5: métricas en /metrics y rebuild_id en cada línea de log de la reconstrucción", async () => {
  try {
    const text = await (await fetch(SEARCH + "/metrics")).text();
    assert.match(text, /^search_index_lag_events \d+$/m);
    assert.match(text, /^search_rebuild_duration_seconds_count\{status="done"\} [1-9]\d*$/m);
    const lines = docker(["logs", "--no-log-prefix", "search"]).split("\n")
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(l => l && typeof l.message === "string" && l.message.startsWith("rebuild_"));
    assert.ok(lines.length >= 5, "no hay líneas de reconstrucción");
    const missing = lines.filter(l => typeof l.rebuild_id !== "string" || !l.rebuild_id);
    assert.equal(missing.length, 0, "líneas de reconstrucción sin rebuild_id");
    const lag = await metric("search_index_lag_events");
    record("R5", true, `search_index_lag_events=${lag} y search_rebuild_duration_seconds presentes; ${lines.length} líneas de log de reconstrucción, todas con rebuild_id`);
  } catch (error) {
    record("R5", false, error.message);
    throw error;
  }
});
