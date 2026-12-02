const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");

const routes = new Set([
  "/health", "/healthz", "/readyz", "/metrics", "/v2/search",
  "/v2/admin/search/rebuild", "/v2/admin/search/digest",
]);
const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const rebuildBounds = [1, 5, 15, 30, 60, 120, 300, 600, 1800];

function routeOf(pathname) {
  if (routes.has(pathname)) return pathname;
  if (/^\/v2\/admin\/search\/rebuild\/[^/]+$/.test(pathname)) return "/v2/admin/search/rebuild/{id}";
  return "unmatched";
}

function log(level, message, fields = {}, output = console.log) {
  output(JSON.stringify({
    ...fields,
    timestamp: new Date().toISOString(),
    level,
    service: "search-svc",
    request_id: fields.request_id || null,
    message,
  }));
}

function probeDatabase(db) {
  const id = "readiness-" + randomUUID();
  db.exec("SAVEPOINT readiness_probe");
  try {
    db.prepare("SELECT entity_type, entity_id, payload_json FROM documents LIMIT 1").all();
    db.prepare("INSERT INTO processed_events (event_id) VALUES (?)").run(id);
  } finally {
    db.exec("ROLLBACK TO readiness_probe; RELEASE readiness_probe");
  }
}

function createObservability(output = console.log) {
  const series = new Map();
  function observe(request, response, pathname) {
    const incoming = request.headers["x-request-id"];
    const requestId = typeof incoming === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(incoming)
      ? incoming : randomUUID();
    response.setHeader("X-Request-ID", requestId);
    const route = routeOf(pathname);
    const method = methods.has(request.method) ? request.method : "OTHER";
    const start = performance.now();
    response.once("finish", () => {
      const duration = (performance.now() - start) / 1000;
      const status = String(response.statusCode);
      const key = JSON.stringify([method, route, status]);
      if (!series.has(key)) series.set(key, { method, route, status, count: 0, sum: 0, buckets: bounds.map(() => 0) });
      const item = series.get(key);
      item.count++;
      item.sum += duration;
      bounds.forEach((bound, i) => { if (duration <= bound) item.buckets[i]++; });
      log(Number(status) >= 500 ? "error" : "info", "http_request", {
        request_id: requestId, method, route, status: response.statusCode,
        duration_ms: Number((duration * 1000).toFixed(3)),
      }, output);
    });
    return requestId;
  }
  function render() {
    const lines = [
      "# HELP search_http_requests_total Completed HTTP requests.",
      "# TYPE search_http_requests_total counter",
      "# HELP search_http_request_duration_seconds HTTP response duration in seconds.",
      "# TYPE search_http_request_duration_seconds histogram",
    ];
    for (const item of series.values()) {
      const labels = `method="${item.method}",route="${item.route}",status="${item.status}"`;
      lines.push(`search_http_requests_total{${labels}} ${item.count}`);
      bounds.forEach((bound, i) => lines.push(`search_http_request_duration_seconds_bucket{${labels},le="${bound}"} ${item.buckets[i]}`));
      lines.push(`search_http_request_duration_seconds_bucket{${labels},le="+Inf"} ${item.count}`);
      lines.push(`search_http_request_duration_seconds_sum{${labels}} ${item.sum}`);
      lines.push(`search_http_request_duration_seconds_count{${labels}} ${item.count}`);
    }
    return lines.join("\n") + "\n";
  }
  return { observe, render };
}

// Métricas específicas de la variante A (R5).
//  - search_index_lag_events: eventos del event store todavía no aplicados
//    al índice (última seq del event store - última seq aplicada).
//  - search_rebuild_duration_seconds: histograma de la duración de las
//    reconstrucciones terminadas, por resultado.
function createIndexMetrics() {
  let storeLastSeq = 0;
  const rebuilds = new Map();
  const events = new Map();
  return {
    setStoreLastSeq(value) {
      if (Number.isSafeInteger(value) && value >= 0) storeLastSeq = value;
    },
    storeLastSeq: () => storeLastSeq,
    eventProcessed(action) {
      events.set(action, (events.get(action) || 0) + 1);
    },
    rebuildFinished(rebuild) {
      if (!rebuild || typeof rebuild.duration_seconds !== "number") return;
      const status = rebuild.status;
      if (!rebuilds.has(status)) rebuilds.set(status, { count: 0, sum: 0, buckets: rebuildBounds.map(() => 0) });
      const item = rebuilds.get(status);
      item.count++;
      item.sum += rebuild.duration_seconds;
      rebuildBounds.forEach((b, i) => { if (rebuild.duration_seconds <= b) item.buckets[i]++; });
    },
    render(index) {
      const applied = index.lastAppliedSeq();
      const lag = Math.max(0, storeLastSeq - applied);
      const running = index.runningRebuild() ? 1 : 0;
      const lines = [
        "# HELP search_index_lag_events Eventos del event store pendientes de aplicar al indice.",
        "# TYPE search_index_lag_events gauge",
        `search_index_lag_events ${lag}`,
        "# HELP search_index_last_applied_seq Ultima seq del event store aplicada al indice.",
        "# TYPE search_index_last_applied_seq gauge",
        `search_index_last_applied_seq ${applied}`,
        "# HELP search_rebuild_running Reconstruccion en curso (1) o no (0).",
        "# TYPE search_rebuild_running gauge",
        `search_rebuild_running ${running}`,
        "# HELP search_rebuild_duration_seconds Duracion de las reconstrucciones terminadas.",
        "# TYPE search_rebuild_duration_seconds histogram",
      ];
      for (const status of ["done", "failed"]) {
        const item = rebuilds.get(status) || { count: 0, sum: 0, buckets: rebuildBounds.map(() => 0) };
        rebuildBounds.forEach((b, i) => lines.push(`search_rebuild_duration_seconds_bucket{status="${status}",le="${b}"} ${item.buckets[i]}`));
        lines.push(`search_rebuild_duration_seconds_bucket{status="${status}",le="+Inf"} ${item.count}`);
        lines.push(`search_rebuild_duration_seconds_sum{status="${status}"} ${item.sum}`);
        lines.push(`search_rebuild_duration_seconds_count{status="${status}"} ${item.count}`);
      }
      lines.push("# HELP search_events_total Eventos recibidos por resultado de aplicacion.");
      lines.push("# TYPE search_events_total counter");
      for (const action of ["indexed", "deleted", "duplicate", "stale"]) {
        lines.push(`search_events_total{result="${action}"} ${events.get(action) || 0}`);
      }
      return lines.join("\n") + "\n";
    },
  };
}

module.exports = { createObservability, createIndexMetrics, probeDatabase, log, routeOf };
