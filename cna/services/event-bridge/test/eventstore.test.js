const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { openBridgeStore } = require("../storage");
const { startApi } = require("../api");

// Validador mínimo equivalente al contrato del sobre, sin dependencias.
const required = ["event_id", "type", "version", "occurred_at", "producer", "request_id", "payload"];
const validate = event => required.every(k => k in event) &&
  Object.keys(event).every(k => required.includes(k)) &&
  /^jeroky\.[a-z0-9_.-]+$/.test(event.type);

function students(n, prefix = "Alumno") {
  return Array.from({ length: n }, (_, i) => ({
    entity_type: "student",
    entity_id: String(i + 1),
    name: `${prefix} ${i + 1}`,
    status: "active",
  }));
}

async function api(t, store) {
  const server = startApi(store, { port: 0, host: "127.0.0.1", output: () => {}, isBrokerReady: () => true });
  await once(server, "listening");
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  return p => fetch(base + p);
}

test("R1: cada sobre queda en el event store con seq creciente y sin huecos", () => {
  const store = openBridgeStore({ file: ":memory:", validate });
  store.recordSnapshot(students(5));
  store.recordSnapshot(students(5, "Editado"));
  store.recordSnapshot(students(3, "Editado"));
  const items = store.eventLog.page(0, 100);
  assert.equal(items.length, 12);
  items.forEach((item, i) => assert.equal(item.seq, i + 1));
  assert.deepEqual(store.eventLog.stats(), { count: 12, last_seq: 12 });
  assert.equal(new Set(items.map(i => i.event.event_id)).size, 12);
});

test("R1: el outbox lleva la misma seq que el event store", () => {
  const store = openBridgeStore({ file: ":memory:", validate });
  store.recordSnapshot(students(3));
  const seqs = [];
  let row;
  while ((row = store.nextOutbox())) {
    seqs.push(row.seq);
    const logged = store.eventLog.page(row.seq - 1, 1)[0];
    assert.equal(logged.event.event_id, row.event_id);
    store.removeOutbox(row.sequence);
  }
  assert.deepEqual(seqs, [1, 2, 3]);
  assert.equal(store.eventLog.stats().count, 3, "publicar no borra el registro");
});

test("R1: un error a mitad de la transacción no deja huecos en seq", () => {
  let fail = false;
  const store = openBridgeStore({ file: ":memory:", validate: e => !fail && validate(e) });
  store.recordSnapshot(students(2));
  fail = true;
  assert.throws(() => store.recordSnapshot(students(4)));
  fail = false;
  store.recordSnapshot(students(4));
  const seqs = store.eventLog.page(0, 100).map(i => i.seq);
  assert.deepEqual(seqs, [1, 2, 3, 4]);
});

test("R1: línea base desde copias previas al event store, una sola vez", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bridge.sqlite");
  // Base de datos con el esquema del TP II (sin event_log ni outbox.seq).
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE snapshots (entity_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);
    CREATE TABLE outbox (sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, event_json TEXT NOT NULL);`);
  const ins = old.prepare("INSERT INTO snapshots VALUES (?, ?)");
  ins.run("1", JSON.stringify({ entity_type: "student", entity_id: "1", name: "Juana Lopez", status: "active" }));
  ins.run("2", JSON.stringify({ entity_type: "student", entity_id: "2", name: "Luciana Velazquez", status: "inactive" }));
  old.close();

  const store = openBridgeStore({ file, validate });
  assert.equal(store.ensureBaseline(), 2);
  assert.equal(store.ensureBaseline(), 0, "no se repite");
  const items = store.eventLog.page(0, 10);
  assert.deepEqual(items.map(i => i.event.type), ["jeroky.entity.updated", "jeroky.entity.deleted"]);
  assert.equal(items[0].event.payload.observation, "polling");
  assert.equal(store.recordSnapshot([
    { entity_type: "student", entity_id: "1", name: "Juana Lopez", status: "active" },
    { entity_type: "student", entity_id: "2", name: "Luciana Velazquez", status: "inactive" },
  ]), 0, "la línea base no genera cambios falsos");
});

test("T1 (unitaria): recorrer /v2/events con limit=7 sobre 50 eventos", async t => {
  const store = openBridgeStore({ file: ":memory:", validate });
  store.recordSnapshot(students(50));
  const get = await api(t, store);
  const seen = [];
  let after = 0;
  for (let guard = 0; guard < 20; guard++) {
    const r = await get(`/v2/events?after_seq=${after}&limit=7`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.items.length <= 7);
    seen.push(...body.items.map(i => i.seq));
    after = body.next_after_seq;
    if (!body.has_more) break;
  }
  assert.deepEqual(seen, Array.from({ length: 50 }, (_, i) => i + 1));
});

test("R1: validación de parámetros y métodos de /v2/events", async t => {
  const store = openBridgeStore({ file: ":memory:", validate });
  const get = await api(t, store);
  for (const q of ["after_seq=-1", "after_seq=abc", "limit=0", "limit=501", "after_seq=1.5"]) {
    assert.equal((await get(`/v2/events?${q}`)).status, 400, q);
  }
  const empty = await (await get("/v2/events")).json();
  assert.deepEqual(empty, { after_seq: 0, limit: 100, items: [], next_after_seq: 0, last_seq: 0, has_more: false });
  const m = await get("/metrics");
  assert.match(await m.text(), /event_store_last_seq 0/);
});
