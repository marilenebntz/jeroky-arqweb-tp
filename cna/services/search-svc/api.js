const http = require("node:http");
const { createObservability, probeDatabase, log } = require("./operational");

const RETRY_AFTER_SECONDS = 5;

function startApi(db, options = {}) {
  const observability = createObservability(options.output);
  const isBrokerReady = options.isBrokerReady || (() => false);
  const index = options.index || null;
  const rebuilder = options.rebuilder || null;
  const indexMetrics = options.indexMetrics || null;

  const server = http.createServer((request, response) => {
    let pathname;
    try { pathname = new URL(request.url, "http://localhost").pathname; }
    catch { pathname = "unmatched"; }
    const requestId = observability.observe(request, response, pathname);
    const send = (status, body, headers = {}) => {
      response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...headers,
      });
      response.end(JSON.stringify(body));
    };
    const onlyMethod = method => {
      if (request.method === method) return true;
      response.setHeader("Allow", method);
      send(405, { error: "Metodo no permitido" });
      return false;
    };

    try {
      const url = new URL(request.url, "http://localhost");

      if (url.pathname === "/healthz" && request.method === "GET") {
        send(200, { status: "alive", service: "search-svc" });
        return;
      }

      if (url.pathname === "/readyz" && request.method === "GET") {
        let database = false;
        let broker = false;
        try { probeDatabase(db); database = true; } catch {}
        try { broker = isBrokerReady() === true; } catch {}
        send(database && broker ? 200 : 503, {
          status: database && broker ? "ready" : "not_ready",
          database: database ? "ok" : "unavailable",
          rabbitmq: broker ? "connected" : "unavailable",
        });
        return;
      }

      if (url.pathname === "/metrics" && request.method === "GET") {
        response.writeHead(200, {
          "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
          "Cache-Control": "no-store",
        });
        let body = observability.render();
        if (index && indexMetrics) body += indexMetrics.render(index);
        response.end(body);
        return;
      }

      if (url.pathname === "/health" && request.method === "GET") {
        db.prepare("SELECT 1").get();
        send(200, { status: "ok", database: "ok" });
        return;
      }

      // ----- Administración del índice (Variante A) -----
      if (index && rebuilder && url.pathname === "/v2/admin/search/rebuild") {
        if (!onlyMethod("POST")) return;
        const { rebuild } = rebuilder.start();
        const statusUrl = `/v2/admin/search/rebuild/${rebuild.rebuild_id}`;
        send(202, {
          rebuild_id: rebuild.rebuild_id,
          status: rebuild.status,
          status_url: statusUrl,
        }, { Location: statusUrl });
        return;
      }

      const rebuildMatch = /^\/v2\/admin\/search\/rebuild\/([^/]+)$/.exec(url.pathname);
      if (index && rebuildMatch) {
        if (!onlyMethod("GET")) return;
        const rebuild = index.getRebuild(decodeURIComponent(rebuildMatch[1]));
        if (!rebuild) {
          send(404, { error: "Reconstruccion inexistente" });
          return;
        }
        send(200, rebuild);
        return;
      }

      if (index && url.pathname === "/v2/admin/search/digest") {
        if (!onlyMethod("GET")) return;
        const running = index.runningRebuild();
        send(200, {
          ...index.digest(),
          last_applied_seq: index.lastAppliedSeq(),
          index_valid: index.indexValid(),
          rebuild_running: running ? running.rebuild_id : null,
        });
        return;
      }

      if (url.pathname !== "/v2/search") {
        send(404, { error: "Ruta inexistente" });
        return;
      }

      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        send(405, { error: "Metodo no permitido" });
        return;
      }

      // R3: nunca se expone un índice a medias. La reconstrucción escribe en
      // tablas aparte, así que /v2/search sigue respondiendo con el índice
      // anterior. Si ese índice no está completo (por ejemplo, se perdió el
      // volumen), se responde 503 con Retry-After hasta que termine.
      if (index) {
        const running = index.runningRebuild();
        if (running && !index.indexValid()) {
          send(503, {
            error: "Indice en reconstruccion",
            rebuild_id: running.rebuild_id,
          }, { "Retry-After": String(RETRY_AFTER_SECONDS) });
          return;
        }
      }

      const pageText = url.searchParams.get("page") ?? "1";
      const limitText = url.searchParams.get("limit") ?? "20";
      const page = Number(pageText);
      const limit = Number(limitText);
      const offset = (page - 1) * limit;

      if (
        !/^[1-9][0-9]*$/.test(pageText) ||
        !/^[1-9][0-9]*$/.test(limitText) ||
        !Number.isSafeInteger(page) ||
        !Number.isSafeInteger(limit) ||
        limit > 100 ||
        !Number.isSafeInteger(offset)
      ) {
        send(400, {
          error: "page debe ser entero positivo y limit entre 1 y 100",
        });
        return;
      }

      const conditions = [];
      const values = [];

      const query = (url.searchParams.get("q") ?? "").trim();
      if (query.length > 500) {
        send(400, { error: "q admite hasta 500 caracteres" });
        return;
      }

      if (query) {
        conditions.push(`EXISTS (
          SELECT 1 FROM json_tree(documents.payload_json) AS field
          WHERE field.type = 'text'
            AND instr(lower(field.value), lower(?)) > 0
        )`);
        values.push(query);
      }

      for (const field of ["type"]) {
        const value = url.searchParams.get(field);
        if (value !== null) {
          conditions.push(
            "entity_type = ?"
          );
          values.push(value);
        }
      }

      const where = conditions.length
        ? `WHERE ${conditions.join(" AND ")}`
        : "";

      const { total } = db.prepare(
        `SELECT COUNT(*) AS total FROM documents ${where}`
      ).get(...values);

      const rows = db.prepare(`
        SELECT entity_type, entity_id, payload_json
        FROM documents ${where}
        ORDER BY entity_type ASC, entity_id ASC
        LIMIT ? OFFSET ?
      `).all(...values, limit, offset);

      send(200, {
        page,
        limit,
        total,
        items: rows.map((row) => ({
          entity_type: row.entity_type,
          entity_id: row.entity_id,
          payload: JSON.parse(row.payload_json),
        })),
      });
    } catch {
      log("error", "search_query_failed", { request_id: requestId }, options.output);
      send(500, { error: "No se pudo consultar busqueda" });
    }
  });

  server.on("error", () => {
    log("error", "http_server_error", {}, options.output);
  });

  server.listen(options.port ?? Number(process.env.PORT || 3000), options.host || "0.0.0.0", () => {
    log("info", "http_server_listening", {}, options.output);
  });
  return server;
}

module.exports = { startApi };
