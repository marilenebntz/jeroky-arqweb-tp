// Event store append-only del event-bridge (Variante A, R1).
//
// Cada sobre que el bridge genera se guarda en event_log en la MISMA
// transacción que lo agrega al outbox. La columna seq es INTEGER PRIMARY KEY
// AUTOINCREMENT: SQLite la asigna creciente, y como el bridge es el único
// escritor y nunca borra filas, la secuencia queda sin huecos (un ROLLBACK
// también revierte el contador).

function ensureEventLog(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      stored_at TEXT NOT NULL,
      event_json TEXT NOT NULL
    );
  `);
  const outboxColumns = db.prepare("PRAGMA table_info(outbox)").all().map(c => c.name);
  if (outboxColumns.length && !outboxColumns.includes("seq")) {
    db.exec("ALTER TABLE outbox ADD COLUMN seq INTEGER");
  }
}

function createEventLog(db) {
  ensureEventLog(db);

  const insert = db.prepare(`
    INSERT INTO event_log (event_id, type, occurred_at, stored_at, event_json)
    VALUES (?, ?, ?, ?, ?)
  `);
  const selectPage = db.prepare(`
    SELECT seq, event_json FROM event_log
    WHERE seq > ?
    ORDER BY seq ASC
    LIMIT ?
  `);
  const selectStats = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(MAX(seq), 0) AS last_seq FROM event_log
  `);

  // Debe llamarse dentro de una transacción abierta por el llamador.
  function append(event, eventJson = JSON.stringify(event)) {
    const result = insert.run(
      event.event_id,
      event.type,
      event.occurred_at,
      new Date().toISOString(),
      eventJson
    );
    return Number(result.lastInsertRowid);
  }

  function page(afterSeq, limit) {
    return selectPage.all(afterSeq, limit).map(row => ({
      seq: Number(row.seq),
      event: JSON.parse(row.event_json),
    }));
  }

  function stats() {
    const row = selectStats.get();
    return { count: Number(row.count), last_seq: Number(row.last_seq) };
  }

  return { append, page, stats };
}

module.exports = { createEventLog, ensureEventLog };
