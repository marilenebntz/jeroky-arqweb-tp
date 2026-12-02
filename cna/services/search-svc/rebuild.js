const { randomUUID } = require("node:crypto");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Lectura del event store del event-bridge (la única fuente de la
// reconstrucción: no se consulta al monolito).
function httpEventSource(baseUrl = process.env.EVENT_STORE_URL || "http://bridge:3000", timeoutMs = 10000) {
  const base = baseUrl.replace(/\/+$/, "");
  return async function fetchPage(afterSeq, limit) {
    const response = await fetch(`${base}/v2/events?after_seq=${afterSeq}&limit=${limit}`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`El event store respondio ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body.items) || !Number.isSafeInteger(body.last_seq)) {
      throw new Error("Respuesta del event store fuera de contrato");
    }
    return body;
  };
}

// Motor de reconstrucción asíncrona (R2/R3). El estado vive en SQLite
// (tabla rebuilds + proyección shadow), no en memoria, para sobrevivir a un
// reinicio del contenedor.
function createRebuilder({
  index,
  fetchPage,
  log = () => {},
  pageSize = Number(process.env.REBUILD_PAGE_SIZE || 100),
  pageDelayMs = Number(process.env.REBUILD_PAGE_DELAY_MS || 0),
  maxRetries = Number(process.env.REBUILD_MAX_RETRIES || 5),
  retryDelayMs = 500,
  onProgress = () => {},
  onFinished = () => {},
}) {
  const active = new Map();

  async function run(id) {
    const started = index.getRebuild(id);
    log("info", "rebuild_running", { rebuild_id: id, checkpoint_seq: started.checkpoint_seq });
    while (true) {
      const current = index.getRebuild(id);
      if (!current || current.status !== "running") return current;

      let page;
      for (let attempt = 1; ; attempt++) {
        try {
          page = await fetchPage(current.checkpoint_seq, pageSize);
          break;
        } catch (error) {
          if (attempt > maxRetries) {
            const failed = index.failRebuild(id, `Event store no disponible: ${error.message}`);
            log("error", "rebuild_failed", { rebuild_id: id, error: failed.error, checkpoint_seq: failed.checkpoint_seq });
            onFinished(failed);
            return failed;
          }
          log("warn", "rebuild_fetch_retry", { rebuild_id: id, attempt, checkpoint_seq: current.checkpoint_seq });
          await sleep(retryDelayMs * attempt);
        }
      }
      onProgress({ rebuild_id: id, store_last_seq: page.last_seq });

      if (!page.items.length) {
        const done = index.finishRebuild(id);
        log("info", "rebuild_done", {
          rebuild_id: id,
          events_applied: done.events_applied,
          events_skipped: done.events_skipped,
          checkpoint_seq: done.checkpoint_seq,
          duration_seconds: done.duration_seconds,
          resumes: done.resumes,
        });
        onFinished(done);
        return done;
      }

      let progress;
      try {
        progress = index.applyRebuildPage(id, page.items);
      } catch (error) {
        const failed = index.failRebuild(id, error.message);
        log("error", "rebuild_failed", { rebuild_id: id, error: failed.error, checkpoint_seq: failed.checkpoint_seq });
        onFinished(failed);
        return failed;
      }
      log("info", "rebuild_progress", {
        rebuild_id: id,
        checkpoint_seq: progress.checkpoint_seq,
        events_applied: progress.events_applied,
        store_last_seq: page.last_seq,
      });
      if (pageDelayMs > 0) await sleep(pageDelayMs);
    }
  }

  function launch(id) {
    if (active.has(id)) return active.get(id);
    const promise = run(id)
      .catch(error => {
        const failed = index.failRebuild(id, error.message);
        log("error", "rebuild_failed", { rebuild_id: id, error: failed && failed.error });
        onFinished(failed);
        return failed;
      })
      .finally(() => active.delete(id));
    active.set(id, promise);
    return promise;
  }

  // POST /v2/admin/search/rebuild: si ya hay una en curso se devuelve esa.
  function start() {
    const running = index.runningRebuild();
    if (running) {
      launch(running.rebuild_id);
      return { created: false, rebuild: running };
    }
    const id = randomUUID();
    const rebuild = index.createRebuild(id);
    log("info", "rebuild_requested", { rebuild_id: id });
    launch(id);
    return { created: true, rebuild };
  }

  // Al arrancar search-svc: retoma la reconstrucción interrumpida desde su
  // punto de control (R3).
  function resumePending() {
    const running = index.runningRebuild();
    if (!running) return null;
    const resumed = index.markResumed(running.rebuild_id);
    log("warn", "rebuild_resumed", {
      rebuild_id: resumed.rebuild_id,
      checkpoint_seq: resumed.checkpoint_seq,
      resumes: resumed.resumes,
    });
    return launch(resumed.rebuild_id);
  }

  return { start, resumePending, wait: id => active.get(id) };
}

module.exports = { createRebuilder, httpEventSource };
