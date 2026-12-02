// Pruebas de contrato: las respuestas reales de event-bridge y search-svc
// cumplen los esquemas de examen/contratos/variante-a.openapi.json.
const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const ROOT = path.resolve(__dirname, "../../..");
const spec = require(path.join(ROOT, "examen/contratos/variante-a.openapi.json"));
const { openBridgeStore } = require(path.join(ROOT, "cna/services/event-bridge/storage"));
const bridgeApi = require(path.join(ROOT, "cna/services/event-bridge/api"));
const { openIndex } = require(path.join(ROOT, "cna/services/search-svc/storage"));
const { createRebuilder } = require(path.join(ROOT, "cna/services/search-svc/rebuild"));
const searchApi = require(path.join(ROOT, "cna/services/search-svc/api"));

// Validador mínimo de JSON Schema (type, required, properties, items, enum,
// pattern, minimum, $ref) suficiente para los esquemas del contrato.
function resolve(schema) {
  if (schema && schema.$ref) {
    const parts = schema.$ref.replace(/^#\//, "").split("/");
    return resolve(parts.reduce((node, key) => node[key], spec));
  }
  return schema;
}
function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}
function check(schemaIn, value, where = "$") {
  const schema = resolve(schemaIn);
  const errors = [];
  if (schema.type) {
    const types = [].concat(schema.type);
    const actual = typeOf(value);
    const ok = types.includes(actual) || (actual === "integer" && types.includes("number"));
    if (!ok) return [`${where}: se esperaba ${types.join("|")} y llegó ${actual}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${where}: ${value} fuera de enum`);
  if (schema.pattern && typeof value === "string" && !new RegExp(schema.pattern).test(value)) errors.push(`${where}: no cumple ${schema.pattern}`);
  if (typeof schema.minimum === "number" && typeof value === "number" && value < schema.minimum) errors.push(`${where}: menor que ${schema.minimum}`);
  if (typeOf(value) === "object") {
    for (const key of schema.required || []) if (!(key in value)) errors.push(`${where}.${key}: requerido`);
    for (const [key, sub] of Object.entries(schema.properties || {})) {
      if (key in value) errors.push(...check(sub, value[key], `${where}.${key}`));
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => errors.push(...check(schema.items, v, `${where}[${i}]`)));
  return errors;
}
function responseSchema(pathKey, method, status) {
  const r = resolve(spec.paths[pathKey][method].responses[String(status)]);
  assert.ok(r, `el contrato no declara ${method.toUpperCase()} ${pathKey} -> ${status}`);
  return r.content?.["application/json"]?.schema;
}
async function conforms(response, pathKey, method) {
  const body = await response.json();
  const schema = responseSchema(pathKey, method, response.status);
  if (schema) assert.deepEqual(check(schema, body), [], `${method.toUpperCase()} ${pathKey} ${response.status}`);
  return body;
}

const validate = e => typeof e.event_id === "string" && /^jeroky\./.test(e.type);
async function listen(t, server) {
  await once(server, "listening");
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test("contrato: el validador detecta respuestas fuera de contrato", () => {
  assert.notDeepEqual(check({ $ref: "#/components/schemas/EventPage" }, { items: [] }), []);
  assert.notDeepEqual(check({ $ref: "#/components/schemas/Rebuild" }, { rebuild_id: "x", status: "rara" }), []);
});

test("contrato: GET /v2/events (200 y 400)", async t => {
  const store = openBridgeStore({ file: ":memory:", validate });
  store.recordSnapshot(Array.from({ length: 5 }, (_, i) => ({
    entity_type: "student", entity_id: String(i + 1), name: `A ${i}`, status: "active",
  })));
  const base = await listen(t, bridgeApi.startApi(store, { port: 0, host: "127.0.0.1", output: () => {} }));
  const ok = await fetch(base + "/v2/events?after_seq=1&limit=2");
  assert.equal(ok.status, 200);
  const body = await conforms(ok, "/v2/events", "get");
  assert.deepEqual(body.items.map(i => i.seq), [2, 3]);
  const bad = await fetch(base + "/v2/events?limit=9999");
  assert.equal(bad.status, 400);
  await conforms(bad, "/v2/events", "get");
});

test("contrato: rebuild (202, 200, 404, 405) y digest (200)", async t => {
  const items = Array.from({ length: 12 }, (_, i) => ({
    seq: i + 1,
    event: {
      event_id: randomUUID(), type: "jeroky.entity.updated", version: 1,
      occurred_at: new Date().toISOString(), producer: "event-bridge", request_id: randomUUID(),
      payload: { entity_type: "student", entity_id: String(i % 4), name: `N${i}`, observation: "polling" },
    },
  }));
  const fetchPage = async (after, limit) => {
    const page = items.filter(i => i.seq > after).slice(0, limit);
    return { items: page, last_seq: items.length };
  };
  const index = openIndex(":memory:");
  const rebuilder = createRebuilder({ index, fetchPage, pageSize: 5 });
  const base = await listen(t, searchApi.startApi(index.db, { port: 0, host: "127.0.0.1", output: () => {}, index, rebuilder }));

  const accepted = await fetch(base + "/v2/admin/search/rebuild", { method: "POST" });
  assert.equal(accepted.status, 202);
  const { rebuild_id, status_url } = await conforms(accepted, "/v2/admin/search/rebuild", "post");
  await rebuilder.wait(rebuild_id);

  const status = await fetch(base + status_url);
  assert.equal(status.status, 200);
  const rebuild = await conforms(status, "/v2/admin/search/rebuild/{rebuild_id}", "get");
  assert.equal(rebuild.status, "done");

  const missing = await fetch(base + "/v2/admin/search/rebuild/" + randomUUID());
  assert.equal(missing.status, 404);
  await conforms(missing, "/v2/admin/search/rebuild/{rebuild_id}", "get");

  const wrong = await fetch(base + "/v2/admin/search/rebuild");
  assert.equal(wrong.status, 405);
  await conforms(wrong, "/v2/admin/search/rebuild", "post");

  const digest = await fetch(base + "/v2/admin/search/digest");
  assert.equal(digest.status, 200);
  const d = await conforms(digest, "/v2/admin/search/digest", "get");
  assert.equal(d.documents, 4);
});

test("contrato: cada ruta nueva del contrato está publicada en el gateway", () => {
  const fs = require("node:fs");
  const script = fs.readFileSync(path.join(ROOT, "examen/aplicar_cambios.py"), "utf8");
  for (const route of ["location = /v2/events", "location ^~ /v2/admin/search/", "add_header Retry-After 5 always;"]) {
    assert.ok(script.includes(route), `falta ${route} en los cambios del gateway`);
  }
  const conf = path.join(ROOT, "cna/deploy/gateway/nginx.conf");
  if (fs.existsSync(conf)) {
    const text = fs.readFileSync(conf, "utf8");
    assert.ok(text.includes("location = /v2/events"), "nginx.conf del gateway sin /v2/events (correr examen/aplicar_cambios.py)");
    assert.ok(text.includes("location ^~ /v2/admin/search/"), "nginx.conf del gateway sin /v2/admin/search/");
  }
});
