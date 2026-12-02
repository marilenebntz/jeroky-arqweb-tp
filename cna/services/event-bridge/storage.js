const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { createEventLog } = require("./eventlog");

// Abre la base del bridge. `validate` es el validador del sobre (contrato
// event-envelope); se inyecta para poder probar sin dependencias externas.
function openBridgeStore({ file = process.env.BRIDGE_DB_PATH || "/data/bridge.sqlite", validate } = {}) {
  if (typeof validate !== "function") throw new Error("Falta el validador del contrato");
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });

  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS snapshots (
      entity_id TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outbox (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      event_json TEXT NOT NULL,
      seq INTEGER
    );
  `);
  const eventLog = createEventLog(db);

  const saveSnapshot = db.prepare(`
    INSERT INTO snapshots (entity_id, payload_json) VALUES (?, ?)
    ON CONFLICT(entity_id)
    DO UPDATE SET payload_json = excluded.payload_json
  `);
  const deleteSnapshot = db.prepare("DELETE FROM snapshots WHERE entity_id = ?");
  const saveOutbox = db.prepare(
    "INSERT INTO outbox (event_id, event_json, seq) VALUES (?, ?, ?)"
  );
  const nextOutboxStmt = db.prepare(
    "SELECT sequence, event_id, event_json, seq FROM outbox ORDER BY sequence LIMIT 1"
  );
  const removeOutboxStmt = db.prepare("DELETE FROM outbox WHERE sequence = ?");
  const outboxCountStmt = db.prepare("SELECT COUNT(*) AS n FROM outbox");

  // Crea el sobre, lo guarda en el event store y en el outbox.
  // Se llama siempre dentro de una transacción.
  function makeEnqueue(observedAt, requestId) {
    let count = 0;
    function enqueue(type, payload) {
      const event = {
        event_id: randomUUID(),
        type,
        version: 1,
        occurred_at: observedAt,
        producer: "event-bridge",
        request_id: requestId,
        payload: {
          ...payload,
          observation: "polling",
        },
      };
      if (!validate(event)) {
        throw new Error("El evento no cumple el contrato");
      }
      const json = JSON.stringify(event);
      const seq = eventLog.append(event, json);
      saveOutbox.run(event.event_id, json, seq);
      count++;
    }
    return { enqueue, count: () => count };
  }

  function recordSnapshot(students) {
    if (!Array.isArray(students)) {
      throw new Error("La lista de alumnos no es valida");
    }

    const current = new Map();
    for (const student of students) {
      if (
        !student ||
        typeof student.entity_id !== "string" ||
        !student.entity_id.trim() ||
        student.entity_type !== "student" ||
        typeof student.name !== "string" ||
        !["active", "inactive"].includes(student.status) ||
        current.has(student.entity_id)
      ) {
        throw new Error("Los datos de alumnos no son validos");
      }
      current.set(student.entity_id, JSON.stringify({
        entity_type: "student",
        entity_id: student.entity_id,
        name: student.name,
        status: student.status,
      }));
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      const previous = new Map(
        db.prepare("SELECT entity_id, payload_json FROM snapshots")
          .all().map(row => [row.entity_id, row.payload_json])
      );
      const { enqueue, count } = makeEnqueue(new Date().toISOString(), randomUUID());

      for (const [id, json] of current) {
        if (previous.get(id) !== json) {
          const payload = JSON.parse(json);
          enqueue(
            payload.status === "inactive"
              ? "jeroky.entity.deleted"
              : "jeroky.entity.updated",
            payload
          );
          saveSnapshot.run(id, json);
        }
      }

      for (const id of previous.keys()) {
        if (!current.has(id)) {
          enqueue("jeroky.entity.deleted", {
            entity_type: "student",
            entity_id: id,
          });
          deleteSnapshot.run(id);
        }
      }

      db.exec("COMMIT");
      return count();
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // Línea base: al activar el event store sobre un bridge que ya tenía
  // alumnos observados, el registro está vacío pero el índice no. Se emite un
  // evento por cada copia guardada, con el mismo payload que habría generado
  // el polling, para que el registro alcance a reconstruir el índice completo.
  function ensureBaseline() {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (eventLog.stats().count > 0) {
        db.exec("COMMIT");
        return 0;
      }
      const rows = db.prepare(
        "SELECT entity_id, payload_json FROM snapshots ORDER BY entity_id"
      ).all();
      const { enqueue, count } = makeEnqueue(new Date().toISOString(), randomUUID());
      for (const row of rows) {
        const payload = JSON.parse(row.payload_json);
        enqueue(
          payload.status === "inactive" ? "jeroky.entity.deleted" : "jeroky.entity.updated",
          payload
        );
      }
      db.exec("COMMIT");
      return count();
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function nextOutbox() {
    const row = nextOutboxStmt.get();
    if (!row) return null;
    return {
      sequence: row.sequence,
      event_id: row.event_id,
      event_json: row.event_json,
      seq: row.seq === null || row.seq === undefined ? null : Number(row.seq),
    };
  }

  function removeOutbox(sequence) {
    removeOutboxStmt.run(sequence);
  }

  function outboxPending() {
    return Number(outboxCountStmt.get().n);
  }

  function probe() {
    db.prepare("SELECT seq FROM event_log LIMIT 1").all();
  }

  return {
    db, eventLog, recordSnapshot, ensureBaseline,
    nextOutbox, removeOutbox, outboxPending, probe,
  };
}

module.exports = { openBridgeStore };
