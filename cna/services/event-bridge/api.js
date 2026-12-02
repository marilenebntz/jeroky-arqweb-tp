const http = require("node:http");
const { randomUUID } = require("node:crypto");

const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 100;
const routes = new Set(["/healthz", "/readyz", "/metrics", "/v2/events"]);

function log(level, message, fields = {}, output = console.log) {
  output(JSON.stringify({
    ...fields,
    timestamp: new Date().toISOString(),
    level,
    service: "event-bridge",
    request_id: fields.request_id || null,
    message,
  }));
}

function parseInteger(text) {
  if (!/^(0|[1-9][0-9]*)$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

// API de solo lectura del event store: GET /v2/events?after_seq=&limit=
function startApi(store, options = {}) {
  const output = options.output || console.log;
  const isBrokerReady = options.isBrokerReady || (() => false);
  const requests = new Map();

  function renderMetrics() {
    const lines = [
      "# HELP bridge_http_requests_total Respuestas HTTP completadas.",
      "# TYPE bridge_http_requests_total counter",
    ];
    for (const [key, value] of requests) {
      const [route, status] = key.split("|");
      lines.push(`bridge_http_requests_total{route="${route}",status="${status}"} ${value}`);
    }
    try {
      const { count, last_seq } = store.eventLog.stats();
      lines.push("# HELP event_store_last_seq Ultima secuencia guardada en el event store.");
      lines.push("# TYPE event_store_last_seq gauge");
      lines.push(`event_store_last_seq ${last_seq}`);
      lines.push("# HELP event_store_events Eventos guardados en el event store.");
      lines.push("# TYPE event_store_events gauge");
      lines.push(`event_store_events ${count}`);
      lines.push("# HELP bridge_outbox_pending Eventos pendientes de publicar.");
      lines.push("# TYPE bridge_outbox_pending gauge");
      lines.push(`bridge_outbox_pending ${store.outboxPending()}`);
    } catch {}
    return lines.join("\n") + "\n";
  }

  const server = http.createServer((request, response) => {
    const incoming = request.headers["x-request-id"];
    const requestId = typeof incoming === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(incoming)
      ? incoming : randomUUID();
    response.setHeader("X-Request-ID", requestId);

    let url;
    try { url = new URL(request.url, "http://localhost"); }
    catch { url = new URL("http://localhost/unmatched"); }
    const route = routes.has(url.pathname) ? url.pathname : "unmatched";
    response.once("finish", () => {
      const key = `${route}|${response.statusCode}`;
      requests.set(key, (requests.get(key) || 0) + 1);
    });

    const send = (status, body) => {
      response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(JSON.stringify(body));
    };

    try {
      if (!routes.has(url.pathname)) {
        send(404, { error: "Ruta inexistente" });
        return;
      }
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        send(405, { error: "Metodo no permitido" });
        return;
      }
      if (url.pathname === "/healthz") {
        send(200, { status: "alive", service: "event-bridge" });
        return;
      }
      if (url.pathname === "/readyz") {
        let database = false;
        let broker = false;
        try { store.probe(); database = true; } catch {}
        try { broker = isBrokerReady() === true; } catch {}
        send(database && broker ? 200 : 503, {
          status: database && broker ? "ready" : "not_ready",
          database: database ? "ok" : "unavailable",
          rabbitmq: broker ? "connected" : "unavailable",
        });
        return;
      }
      if (url.pathname === "/metrics") {
        response.writeHead(200, {
          "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
          "Cache-Control": "no-store",
        });
        response.end(renderMetrics());
        return;
      }

      const afterSeq = parseInteger(url.searchParams.get("after_seq") ?? "0");
      const limit = parseInteger(url.searchParams.get("limit") ?? String(DEFAULT_LIMIT));
      if (afterSeq === null || limit === null || limit < 1 || limit > MAX_LIMIT) {
        send(400, { error: `after_seq debe ser entero >= 0 y limit entre 1 y ${MAX_LIMIT}` });
        return;
      }
      const { last_seq } = store.eventLog.stats();
      const items = store.eventLog.page(afterSeq, limit);
      const nextAfterSeq = items.length ? items[items.length - 1].seq : afterSeq;
      send(200, {
        after_seq: afterSeq,
        limit,
        items,
        next_after_seq: nextAfterSeq,
        last_seq,
        has_more: nextAfterSeq < last_seq,
      });
    } catch {
      log("error", "event_store_query_failed", { request_id: requestId }, output);
      send(500, { error: "No se pudo consultar el event store" });
    }
  });

  server.on("error", () => log("error", "http_server_error", {}, output));
  server.listen(options.port ?? Number(process.env.PORT || 3000), options.host || "0.0.0.0", () => {
    log("info", "http_server_listening", {}, output);
  });
  return server;
}

module.exports = { startApi, log, MAX_LIMIT };
