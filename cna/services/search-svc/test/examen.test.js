const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openIndex } = require("../storage");
const { createRebuilder } = require("../rebuild");
const { createIndexMetrics } = require("../operational");
const { startApi } = require("../api");

const sleep = ms => new Promise(r => setTimeout(r, ms));

function envelope(type, payload) {
  return {
    event_id: randomUUID(),
    type,
    version: 1,
    occurred_at: new Date().toISOString(),
    producer: "event-bridge",
    request_id: randomUUID(),
    payload: { ...payload, observation: "polling" },
  };
}

// Event store simulado: lista de {seq, event} con seq 1..n sin huecos.
function fakeStore() {
  const items = [];
  const store = {
    items,
    append(event) { items.push({ seq: items.length + 1, event }); return items.length; },
    down: false,
    async fetchPage(after, limit) {
      if (store.down) throw new Error("connect ECONNREFUSED");
      const page = items.filter(i => i.seq > after).slice(0, limit);
      return { items: page, last_seq: items.length, next_after_seq: page.length ? page.at(-1).seq : after };
    },
  };
  return store;
}

// n eventos sintéticos: altas, ediciones y bajas mezcladas.
function synthetic(store, n, entities = 60) {
  for (let i = 0; i < n; i++) {
    const id = String((i * 7) % entities + 1);
    const type = i % 9 === 8 ? "jeroky.entity.deleted" : "jeroky.entity.updated";
    store.append(envelope(type, { entity_type: "student", entity_id: id, name: `Alumno ${id} v${i}`, status: "active" }));
  }
}

function feedLive(index, store) {
  for (const { seq, event } of store.items) index.applyEvent(event, seq);
}

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "search-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "search.sqlite");
}

test("R4: duplicado y evento atrasado no cambian el índice", () => {
  const index = openIndex(":memory:");
  const v1 = envelope("jeroky.entity.updated", { entity_type: "student", entity_id: "1", name: "Juana", status: "active" });
  const v2 = envelope("jeroky.entity.updated", { entity_type: "student", entity_id: "1", name: "Juana Lopez", status: "active" });
  assert.equal(index.applyEvent(v1, 1), "indexed");
  assert.equal(index.applyEvent(v2, 2), "indexed");
  const before = index.digest();
  assert.equal(index.applyEvent(v2, 2), "duplicate");
  const late = envelope("jeroky.entity.updated", { entity_type: "student", entity_id: "1", name: "Atrasado", status: "active" });
  assert.equal(index.applyEvent(late, 1), "stale");
  assert.deepEqual(index.digest(), before);
  assert.equal(index.lastAppliedSeq(), 2);
});

test("R4: una baja no se revierte con una edición atrasada", () => {
  const index = openIndex(":memory:");
  index.applyEvent(envelope("jeroky.entity.updated", { entity_type: "student", entity_id: "9", name: "A", status: "active" }), 3);
  index.applyEvent(envelope("jeroky.entity.deleted", { entity_type: "student", entity_id: "9", name: "A", status: "inactive" }), 5);
  assert.equal(index.applyEvent(envelope("jeroky.entity.updated", { entity_type: "student", entity_id: "9", name: "B", status: "active" }), 4), "stale");
  assert.equal(index.digest().documents, 0);
});

test("R4: el digest no depende del orden de llegada", () => {
  const store = fakeStore();
  synthetic(store, 120);
  const ordered = openIndex(":memory:");
  feedLive(ordered, store);
  const shuffled = openIndex(":memory:");
  const copy = [...store.items].sort(() => Math.random() - 0.5);
  for (const { seq, event } of copy) shuffled.applyEvent(event, seq);
  assert.equal(shuffled.digest().digest, ordered.digest().digest);
});

test("T2 (unitaria): 200 eventos, borrar el índice, reconstruir y obtener el mismo hash", async () => {
  const store = fakeStore();
  synthetic(store, 200);
  const original = openIndex(":memory:");
  feedLive(original, store);
  const expected = original.digest();

  const lost = openIndex(":memory:");
  assert.equal(lost.digest().documents, 0);
  const rebuilder = createRebuilder({ index: lost, fetchPage: store.fetchPage, pageSize: 17 });
  const { rebuild } = rebuilder.start();
  const done = await rebuilder.wait(rebuild.rebuild_id);
  assert.equal(done.status, "done");
  assert.equal(done.checkpoint_seq, 200);
  assert.equal(done.events_applied + done.events_skipped, 200);
  assert.equal(typeof done.duration_seconds, "number");
  assert.deepEqual(lost.digest(), expected);

  // Reconstruir dos veces da el mismo hash.
  const again = rebuilder.start();
  await rebuilder.wait(again.rebuild.rebuild_id);
  assert.deepEqual(lost.digest(), expected);
});

test("T3 (unitaria): reinicio a mitad de la reconstrucción, se retoma desde el punto de control", async t => {
  const file = tmpFile(t);
  const store = fakeStore();
  synthetic(store, 200);
  const reference = openIndex(":memory:");
  feedLive(reference, store);

  // Índice previo completo y vigente.
  let index = openIndex(file);
  feedLive(index, store);
  const oldDigest = index.digest();

  // Primera "vida" del proceso: arranca la reconstrucción y aplica 3 páginas.
  const id = randomUUID();
  index.createRebuild(id);
  let after = 0;
  for (let p = 0; p < 3; p++) {
    const page = await store.fetchPage(after, 20);
    const progress = index.applyRebuildPage(id, page.items);
    after = progress.checkpoint_seq;
    assert.deepEqual(index.digest(), oldDigest, "nunca se expone el índice a medias");
  }
  index.db.close(); // el contenedor muere

  // Segunda vida: retoma desde el checkpoint guardado.
  index = openIndex(file);
  assert.equal(index.runningRebuild().checkpoint_seq, 60);
  const logs = [];
  const rebuilder = createRebuilder({
    index, fetchPage: store.fetchPage, pageSize: 20,
    log: (level, message, fields) => logs.push({ level, message, ...fields }),
  });
  const done = await rebuilder.resumePending();
  assert.equal(done.status, "done");
  assert.equal(done.resumes, 1);
  assert.deepEqual(index.digest(), reference.digest());
  assert.ok(logs.some(l => l.message === "rebuild_resumed" && l.rebuild_id === id));
  index.db.close();
});

test("R3: con índice incompleto, /v2/search responde 503 con Retry-After durante la reconstrucción", async t => {
  const store = fakeStore();
  synthetic(store, 40);
  const index = openIndex(":memory:"); // volumen nuevo: índice no válido
  const rebuilder = createRebuilder({ index, fetchPage: store.fetchPage, pageSize: 5, pageDelayMs: 30 });
  const server = startApi(index.db, { port: 0, host: "127.0.0.1", output: () => {}, index, rebuilder, isBrokerReady: () => true });
  await once(server, "listening");
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const post = await fetch(base + "/v2/admin/search/rebuild", { method: "POST" });
  const { rebuild_id } = await post.json();
  const during = await fetch(base + "/v2/search?q=Alumno");
  assert.equal(during.status, 503);
  assert.equal(during.headers.get("retry-after"), "5");
  assert.equal((await during.json()).rebuild_id, rebuild_id);

  await rebuilder.wait(rebuild_id);
  const after = await fetch(base + "/v2/search?q=Alumno&limit=100");
  assert.equal(after.status, 200);
  assert.equal((await after.json()).total, index.digest().documents);
});

test("R3: con índice vigente, durante la reconstrucción se responde con el índice anterior completo", async t => {
  const store = fakeStore();
  synthetic(store, 60);
  const index = openIndex(":memory:");
  feedLive(index, store);
  index.db.prepare("UPDATE meta SET value = '1' WHERE key = 'index_valid'").run();
  const total = index.digest().documents;
  const rebuilder = createRebuilder({ index, fetchPage: store.fetchPage, pageSize: 5, pageDelayMs: 20 });
  const server = startApi(index.db, { port: 0, host: "127.0.0.1", output: () => {}, index, rebuilder });
  await once(server, "listening");
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { rebuild_id } = await (await fetch(base + "/v2/admin/search/rebuild", { method: "POST" })).json();
  let checks = 0;
  while (index.runningRebuild()) {
    const r = await fetch(base + "/v2/search?q=Alumno&limit=100");
    assert.equal(r.status, 200);
    assert.equal((await r.json()).total, total, "sin resultados parciales");
    checks++;
    await sleep(10);
  }
  assert.ok(checks > 3);
  assert.equal(index.getRebuild(rebuild_id).status, "done");
});

test("T4 (unitaria): una edición publicada durante la reconstrucción queda en su versión nueva", async () => {
  const store = fakeStore();
  synthetic(store, 100);
  const index = openIndex(":memory:");
  feedLive(index, store);

  let injected = false;
  const fetchPage = async (after, limit) => {
    const page = await store.fetchPage(after, limit);
    if (!injected && after >= 30) {
      injected = true;
      // Llega una edición nueva: el bridge la guarda y el consumidor en vivo
      // la aplica al índice live mientras la reconstrucción sigue.
      const edit = envelope("jeroky.entity.updated", { entity_type: "student", entity_id: "3", name: "Editada Durante", status: "active" });
      const seq = store.append(edit);
      index.applyEvent(edit, seq);
      // Y además se reciben un duplicado y uno atrasado.
      index.applyEvent(edit, seq);
      index.applyEvent(envelope("jeroky.entity.updated", { entity_type: "student", entity_id: "3", name: "Vieja", status: "active" }), 2);
    }
    return page;
  };
  const rebuilder = createRebuilder({ index, fetchPage, pageSize: 10 });
  const { rebuild } = rebuilder.start();
  const done = await rebuilder.wait(rebuild.rebuild_id);
  assert.equal(done.status, "done");
  const doc = index.db.prepare("SELECT payload_json FROM documents WHERE entity_id = '3'").get();
  assert.equal(JSON.parse(doc.payload_json).name, "Editada Durante");

  const reference = openIndex(":memory:");
  feedLive(reference, store);
  assert.deepEqual(index.digest(), reference.digest());
});

test("T4 (unitaria): edición consumida en vivo justo después de leer la última página no se pierde", async () => {
  const store = fakeStore();
  synthetic(store, 40);
  const index = openIndex(":memory:");
  feedLive(index, store);
  let injected = false;
  const fetchPage = async (after, limit) => {
    const page = await store.fetchPage(after, limit);
    if (!page.items.length && !injected) {
      // La respuesta vacía ya se calculó, pero antes de que llegue el mensaje
      // AMQP de la edición nueva se aplica en vivo.
      injected = true;
      const edit = envelope("jeroky.entity.updated", { entity_type: "student", entity_id: "5", name: "Ultimo segundo", status: "active" });
      index.applyEvent(edit, store.append(edit));
    }
    return page;
  };
  const rebuilder = createRebuilder({ index, fetchPage, pageSize: 10 });
  await rebuilder.wait(rebuilder.start().rebuild.rebuild_id);
  const doc = index.db.prepare("SELECT payload_json FROM documents WHERE entity_id = '5'").get();
  assert.equal(JSON.parse(doc.payload_json).name, "Ultimo segundo");
});

test("T4 (unitaria): edición guardada en el event store pero aún no consumida también entra", async () => {
  const store = fakeStore();
  synthetic(store, 50);
  const index = openIndex(":memory:");
  feedLive(index, store);
  let injected = false;
  const fetchPage = async (after, limit) => {
    if (!injected && after >= 20) {
      injected = true;
      store.append(envelope("jeroky.entity.updated", { entity_type: "student", entity_id: "8", name: "Solo en el store", status: "active" }));
    }
    return store.fetchPage(after, limit);
  };
  const rebuilder = createRebuilder({ index, fetchPage, pageSize: 10 });
  await rebuilder.wait(rebuilder.start().rebuild.rebuild_id);
  const doc = index.db.prepare("SELECT payload_json FROM documents WHERE entity_id = '8'").get();
  assert.equal(JSON.parse(doc.payload_json).name, "Solo en el store");
});

test("R2/R3: event store caído o con huecos -> failed y el índice anterior queda intacto", async () => {
  const store = fakeStore();
  synthetic(store, 30);
  const index = openIndex(":memory:");
  feedLive(index, store);
  const before = index.digest();

  store.down = true;
  const r1 = createRebuilder({ index, fetchPage: store.fetchPage, maxRetries: 2, retryDelayMs: 1 });
  const failed = await r1.wait(r1.start().rebuild.rebuild_id);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /Event store no disponible/);
  assert.deepEqual(index.digest(), before);

  store.down = false;
  const gappy = async (after, limit) => {
    const page = await store.fetchPage(after, limit);
    return { ...page, items: page.items.filter(i => i.seq !== 12) };
  };
  const r2 = createRebuilder({ index, fetchPage: gappy, pageSize: 10 });
  const gap = await r2.wait(r2.start().rebuild.rebuild_id);
  assert.equal(gap.status, "failed");
  assert.match(gap.error, /Hueco/);
  assert.deepEqual(index.digest(), before);
});

test("R2/R4/R5: endpoints de administración, métricas y logs con rebuild_id", async t => {
  const store = fakeStore();
  synthetic(store, 25);
  const index = openIndex(":memory:");
  const logs = [];
  const metrics = createIndexMetrics();
  const rebuilder = createRebuilder({
    index, fetchPage: store.fetchPage, pageSize: 5, pageDelayMs: 20,
    log: (level, message, fields) => logs.push({ level, message, ...fields }),
    onProgress: ({ store_last_seq }) => metrics.setStoreLastSeq(store_last_seq),
    onFinished: r => metrics.rebuildFinished(r),
  });
  const server = startApi(index.db, { port: 0, host: "127.0.0.1", output: () => {}, index, rebuilder, indexMetrics: metrics });
  await once(server, "listening");
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const first = await fetch(base + "/v2/admin/search/rebuild", { method: "POST" });
  assert.equal(first.status, 202);
  const body = await first.json();
  assert.match(body.rebuild_id, /^[0-9a-f-]{36}$/);
  assert.equal(first.headers.get("location"), `/v2/admin/search/rebuild/${body.rebuild_id}`);
  const second = await (await fetch(base + "/v2/admin/search/rebuild", { method: "POST" })).json();
  assert.equal(second.rebuild_id, body.rebuild_id, "una sola reconstrucción a la vez");

  const running = await (await fetch(base + body.status_url)).json();
  assert.equal(running.status, "running");
  await rebuilder.wait(body.rebuild_id);
  const done = await (await fetch(base + body.status_url)).json();
  assert.equal(done.status, "done");
  assert.equal(done.events_applied + done.events_skipped, 25);

  assert.equal((await fetch(base + "/v2/admin/search/rebuild/no-existe")).status, 404);
  assert.equal((await fetch(base + "/v2/admin/search/rebuild")).status, 405);
  assert.equal((await fetch(base + "/v2/admin/search/digest", { method: "POST" })).status, 405);
  const digest = await (await fetch(base + "/v2/admin/search/digest")).json();
  assert.equal(digest.algorithm, "sha256");
  assert.match(digest.digest, /^[0-9a-f]{64}$/);
  assert.equal(digest.digest, index.digest().digest);

  const text = await (await fetch(base + "/metrics")).text();
  assert.match(text, /^search_index_lag_events 0$/m);
  assert.match(text, /^search_rebuild_duration_seconds_count\{status="done"\} 1$/m);
  const rebuildLogs = logs.filter(l => l.message.startsWith("rebuild_"));
  assert.ok(rebuildLogs.length >= 5);
  assert.ok(rebuildLogs.every(l => l.rebuild_id === body.rebuild_id));
});

test("R5: search_index_lag_events refleja eventos pendientes", () => {
  const index = openIndex(":memory:");
  const metrics = createIndexMetrics();
  index.applyEvent(envelope("jeroky.entity.updated", { entity_type: "student", entity_id: "1", name: "A", status: "active" }), 4);
  metrics.setStoreLastSeq(10);
  assert.match(metrics.render(index), /^search_index_lag_events 6$/m);
});
