const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const EVENT_TYPES = ["jeroky.entity.updated", "jeroky.entity.deleted"];

// Un juego de tablas = una proyección. "live" es el índice que responde
// /v2/search; "shadow" es la copia que arma una reconstrucción en curso y que
// solo reemplaza a la live al terminar, en una única transacción (R3).
const TABLES = {
  live: { docs: "documents", versions: "entity_versions", processed: "processed_events" },
  shadow: { docs: "rb_documents", versions: "rb_versions", processed: "rb_processed" },
};

function isIndexable(event) {
  return Boolean(
    event && EVENT_TYPES.includes(event.type) &&
    event.payload &&
    typeof event.payload.entity_type === "string" && event.payload.entity_type.trim() &&
    typeof event.payload.entity_id === "string" && event.payload.entity_id.trim()
  );
}

function openIndex(file = process.env.SEARCH_DB_PATH || "/data/search.sqlite") {
  const existed = file !== ":memory:" && fs.existsSync(file);
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });

  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
  `);
  const hadDocuments = existed && db.prepare(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'documents'"
  ).get().n > 0;

  for (const t of Object.values(TABLES)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${t.docs} (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (entity_type, entity_id)
      );
      CREATE TABLE IF NOT EXISTS ${t.versions} (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        last_seq INTEGER NOT NULL,
        PRIMARY KEY (entity_type, entity_id)
      );
      CREATE TABLE IF NOT EXISTS ${t.processed} (
        event_id TEXT PRIMARY KEY
      );
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rebuilds (
      rebuild_id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
      requested_at TEXT NOT NULL,
      started_at_ms INTEGER NOT NULL,
      finished_at TEXT,
      checkpoint_seq INTEGER NOT NULL DEFAULT 0,
      events_applied INTEGER NOT NULL DEFAULT 0,
      events_skipped INTEGER NOT NULL DEFAULT 0,
      resumes INTEGER NOT NULL DEFAULT 0,
      duration_seconds REAL,
      error TEXT
    );
  `);

  const getMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const setMeta = db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  // Un índice que ya existía antes de esta versión se considera completo.
  // Uno nuevo (volumen perdido) no lo es hasta terminar una reconstrucción.
  if (!getMeta.get("index_valid")) {
    const docs = hadDocuments ? db.prepare("SELECT COUNT(*) AS n FROM documents").get().n : 0;
    setMeta.run("index_valid", docs > 0 ? "1" : "0");
  }
  if (!getMeta.get("last_applied_seq")) setMeta.run("last_applied_seq", "0");

  function statements(t) {
    return {
      isProcessed: db.prepare(`SELECT 1 AS x FROM ${t.processed} WHERE event_id = ?`),
      markProcessed: db.prepare(`INSERT INTO ${t.processed} (event_id) VALUES (?) ON CONFLICT(event_id) DO NOTHING`),
      getVersion: db.prepare(`SELECT last_seq FROM ${t.versions} WHERE entity_type = ? AND entity_id = ?`),
      setVersion: db.prepare(`
        INSERT INTO ${t.versions} (entity_type, entity_id, last_seq) VALUES (?, ?, ?)
        ON CONFLICT(entity_type, entity_id) DO UPDATE SET last_seq = excluded.last_seq
      `),
      upsertDoc: db.prepare(`
        INSERT INTO ${t.docs} (entity_type, entity_id, payload_json) VALUES (?, ?, ?)
        ON CONFLICT(entity_type, entity_id) DO UPDATE SET payload_json = excluded.payload_json
      `),
      deleteDoc: db.prepare(`DELETE FROM ${t.docs} WHERE entity_type = ? AND entity_id = ?`),
      getDoc: db.prepare(`SELECT payload_json FROM ${t.docs} WHERE entity_type = ? AND entity_id = ?`),
    };
  }
  const live = statements(TABLES.live);
  const shadow = statements(TABLES.shadow);

  // Aplica un evento a una proyección. Reglas de consistencia (R4):
  //  - mismo event_id ya aplicado            -> "duplicate", no cambia nada
  //  - seq <= último seq aplicado a la entidad -> "stale", no cambia nada
  //  - si no, actualiza o borra el documento y guarda el seq de la entidad.
  // Los eventos sin seq (publicados antes de esta versión) se aplican sin
  // control de orden, como en el TP II.
  function applyTo(s, event, seq) {
    if (s.isProcessed.get(event.event_id)) return "duplicate";
    s.markProcessed.run(event.event_id);
    const { entity_type, entity_id } = event.payload;
    if (seq !== null) {
      const version = s.getVersion.get(entity_type, entity_id);
      if (version && seq <= Number(version.last_seq)) return "stale";
      s.setVersion.run(entity_type, entity_id, seq);
    }
    if (event.type === "jeroky.entity.deleted") {
      s.deleteDoc.run(entity_type, entity_id);
      return "deleted";
    }
    s.upsertDoc.run(entity_type, entity_id, JSON.stringify(event.payload));
    return "indexed";
  }

  function bumpLastApplied(seq) {
    if (seq === null) return;
    const current = Number(getMeta.get("last_applied_seq").value);
    if (seq > current) setMeta.run("last_applied_seq", String(seq));
  }

  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // Consumo en vivo desde RabbitMQ.
  function applyEvent(event, seq = null) {
    return transaction(() => {
      const action = applyTo(live, event, seq);
      bumpLastApplied(seq);
      return action;
    });
  }

  function digest(table = TABLES.live.docs) {
    const hash = createHash("sha256");
    let documents = 0;
    for (const row of db.prepare(
      `SELECT entity_type, entity_id, payload_json FROM ${table} ORDER BY entity_type ASC, entity_id ASC`
    ).iterate()) {
      hash.update(`${row.entity_type}\t${row.entity_id}\t${row.payload_json}\n`);
      documents++;
    }
    return { algorithm: "sha256", digest: hash.digest("hex"), documents };
  }

  // ----- Reconstrucciones -----
  const selectRebuild = db.prepare("SELECT * FROM rebuilds WHERE rebuild_id = ?");
  const selectRunning = db.prepare("SELECT * FROM rebuilds WHERE status = 'running' ORDER BY started_at_ms LIMIT 1");

  function view(row) {
    if (!row) return null;
    const finished = row.status !== "running";
    return {
      rebuild_id: row.rebuild_id,
      status: row.status,
      requested_at: row.requested_at,
      finished_at: row.finished_at,
      checkpoint_seq: Number(row.checkpoint_seq),
      events_applied: Number(row.events_applied),
      events_skipped: Number(row.events_skipped),
      resumes: Number(row.resumes),
      duration_seconds: finished
        ? row.duration_seconds
        : Number(((Date.now() - Number(row.started_at_ms)) / 1000).toFixed(3)),
      error: row.error,
    };
  }

  function clearShadow() {
    for (const name of Object.values(TABLES.shadow)) db.exec(`DELETE FROM ${name}`);
  }

  function createRebuild(id, now = Date.now()) {
    return transaction(() => {
      if (selectRunning.get()) throw new Error("Ya hay una reconstruccion en curso");
      clearShadow();
      db.prepare(`
        INSERT INTO rebuilds (rebuild_id, status, requested_at, started_at_ms)
        VALUES (?, 'running', ?, ?)
      `).run(id, new Date(now).toISOString(), now);
      return view(selectRebuild.get(id));
    });
  }

  // Aplica una página del event store a la proyección shadow y avanza el punto
  // de control en la misma transacción: si el proceso muere, al volver se
  // retoma exactamente desde checkpoint_seq.
  function applyRebuildPage(id, items) {
    return transaction(() => {
      const row = selectRebuild.get(id);
      if (!row || row.status !== "running") throw new Error("La reconstruccion no esta en curso");
      let expected = Number(row.checkpoint_seq) + 1;
      let applied = 0;
      let skipped = 0;
      for (const item of items) {
        if (item.seq !== expected) {
          throw Object.assign(new Error(`Hueco en el event store: se esperaba seq ${expected} y llego ${item.seq}`), { fatal: true });
        }
        expected++;
        if (!isIndexable(item.event)) { skipped++; continue; }
        const action = applyTo(shadow, item.event, item.seq);
        if (action === "duplicate" || action === "stale") skipped++;
        else applied++;
      }
      db.prepare(`
        UPDATE rebuilds SET checkpoint_seq = ?, events_applied = events_applied + ?, events_skipped = events_skipped + ?
        WHERE rebuild_id = ?
      `).run(expected - 1, applied, skipped, id);
      return view(selectRebuild.get(id));
    });
  }

  // Cierra la reconstrucción: incorpora lo que el consumidor en vivo aplicó
  // mientras tanto (entidades cuya versión live es más nueva) y reemplaza el
  // índice live por la shadow en una única transacción.
  function finishRebuild(id, now = Date.now()) {
    return transaction(() => {
      const row = selectRebuild.get(id);
      if (!row || row.status !== "running") throw new Error("La reconstruccion no esta en curso");

      const newer = db.prepare(`
        SELECT v.entity_type, v.entity_id, v.last_seq
        FROM entity_versions v
        LEFT JOIN rb_versions r ON r.entity_type = v.entity_type AND r.entity_id = v.entity_id
        WHERE r.last_seq IS NULL OR v.last_seq > r.last_seq
      `).all();
      for (const v of newer) {
        const doc = live.getDoc.get(v.entity_type, v.entity_id);
        if (doc) shadow.upsertDoc.run(v.entity_type, v.entity_id, doc.payload_json);
        else shadow.deleteDoc.run(v.entity_type, v.entity_id);
        shadow.setVersion.run(v.entity_type, v.entity_id, Number(v.last_seq));
      }

      db.exec(`
        DELETE FROM documents;
        INSERT INTO documents SELECT entity_type, entity_id, payload_json FROM rb_documents;
        DELETE FROM entity_versions;
        INSERT INTO entity_versions SELECT entity_type, entity_id, last_seq FROM rb_versions;
        INSERT OR IGNORE INTO processed_events SELECT event_id FROM rb_processed;
      `);
      clearShadow();
      bumpLastApplied(Number(row.checkpoint_seq));
      setMeta.run("index_valid", "1");
      const duration = Number(((now - Number(row.started_at_ms)) / 1000).toFixed(3));
      db.prepare(`
        UPDATE rebuilds SET status = 'done', finished_at = ?, duration_seconds = ? WHERE rebuild_id = ?
      `).run(new Date(now).toISOString(), duration, id);
      return view(selectRebuild.get(id));
    });
  }

  function failRebuild(id, message, now = Date.now()) {
    return transaction(() => {
      const row = selectRebuild.get(id);
      if (!row || row.status !== "running") return view(row);
      clearShadow();
      const duration = Number(((now - Number(row.started_at_ms)) / 1000).toFixed(3));
      db.prepare(`
        UPDATE rebuilds SET status = 'failed', finished_at = ?, duration_seconds = ?, error = ? WHERE rebuild_id = ?
      `).run(new Date(now).toISOString(), duration, String(message).slice(0, 300), id);
      return view(selectRebuild.get(id));
    });
  }

  function markResumed(id) {
    db.prepare("UPDATE rebuilds SET resumes = resumes + 1 WHERE rebuild_id = ?").run(id);
    return view(selectRebuild.get(id));
  }

  return {
    db,
    applyEvent,
    digest,
    isIndexable,
    indexValid: () => getMeta.get("index_valid").value === "1",
    lastAppliedSeq: () => Number(getMeta.get("last_applied_seq").value),
    getRebuild: id => view(selectRebuild.get(id)),
    runningRebuild: () => view(selectRunning.get()),
    createRebuild,
    applyRebuildPage,
    finishRebuild,
    failRebuild,
    markResumed,
  };
}

module.exports = { openIndex, isIndexable, EVENT_TYPES };
