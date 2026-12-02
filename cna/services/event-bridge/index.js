const amqp = require("amqplib");
const { openBridgeStore } = require("./storage");
const { buildValidator } = require("./contract");
const { getStudents } = require("./jeroky");
const { startApi } = require("./api");

const store = openBridgeStore({ validate: buildValidator() });
const readiness = { broker: false };

async function main() {
  const pollInterval = Number(process.env.POLL_INTERVAL_MS || 1000);
  if (!Number.isSafeInteger(pollInterval) || pollInterval < 250 || pollInterval > 60000) {
    throw new Error("POLL_INTERVAL_MS debe ser entero entre 250 y 60000");
  }

  // API del event store (R1). Se levanta antes del broker para poder leer
  // el registro aunque RabbitMQ no esté disponible.
  const server = startApi(store, { isBrokerReady: () => readiness.broker });
  server.on("error", () => process.exit(1));

  const baseline = store.ensureBaseline();
  if (baseline) {
    console.log(JSON.stringify({ action: "event_store_baseline", events: baseline }));
  }

  const connection = await amqp.connect({
    hostname: process.env.RABBITMQ_HOST || "rabbitmq",
    username: process.env.RABBITMQ_DEFAULT_USER,
    password: process.env.RABBITMQ_DEFAULT_PASS,
    vhost: "/",
    heartbeat: 30,
  });

  connection.on("error", () => {
    console.error("Error de conexion con RabbitMQ");
    process.exit(1);
  });
  connection.on("close", () => { readiness.broker = false; process.exit(1); });

  const channel = await connection.createConfirmChannel();

  channel.on("error", () => {
    console.error("Error en el canal de publicacion");
    process.exit(1);
  });
  channel.on("close", () => { readiness.broker = false; process.exit(1); });
  channel.on("return", () => {
    console.error("Evento sin ruta: queda pendiente en SQLite");
    process.exit(1);
  });

  await channel.checkExchange("jeroky.events");
  await channel.checkQueue("jeroky.search");
  await channel.checkQueue("jeroky.audit");
  readiness.broker = true;

  async function publishPending() {
    let row;
    while ((row = store.nextOutbox())) {
      const event = JSON.parse(row.event_json);
      // La secuencia del event store viaja en una cabecera AMQP para que
      // search-svc pueda descartar eventos atrasados (R4) sin cambiar el sobre.
      const headers = row.seq === null ? {} : { "x-event-seq": row.seq };

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("RabbitMQ no confirmo a tiempo"));
        }, 15000);

        try {
          channel.publish(
            "jeroky.events",
            event.type,
            Buffer.from(row.event_json),
            {
              persistent: true,
              mandatory: true,
              contentType: "application/json",
              messageId: event.event_id,
              correlationId: event.request_id,
              headers,
            },
            error => {
              clearTimeout(timer);
              if (error) reject(error);
              else resolve();
            }
          );
        } catch (error) {
          clearTimeout(timer);
          reject(error);
        }
      });

      store.removeOutbox(row.sequence);
      console.log(JSON.stringify({
        action: "event_published",
        event_id: event.event_id,
        seq: row.seq,
        type: event.type,
        request_id: event.request_id,
      }));
    }
  }

  console.log(JSON.stringify({ action: "bridge_started", poll_interval_ms: pollInterval }));

  while (true) {
    await publishPending();

    try {
      const students = await getStudents();
      const count = store.recordSnapshot(students);
      console.log(JSON.stringify({
        action: "snapshot_checked",
        students: students.length,
        new_events: count,
      }));
    } catch {
      console.error("No se pudo actualizar la copia de alumnos");
    }

    await publishPending();
    await new Promise(resolve => setTimeout(resolve, pollInterval));
  }
}

main().catch(() => {
  console.error("Bridge detenido por un error. Revisar conexion y configuracion");
  process.exit(1);
});
