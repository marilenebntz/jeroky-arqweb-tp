// Monolito simulado para el CI. Respeta la API real de Jeroky que usa el
// event-bridge (cna/services/event-bridge/jeroky.js):
//   POST /api/auth/login {email, password} -> {access_token}
//   GET  /api/students (Bearer)            -> [{id, firstName, lastName, status}]
// Además expone /__stub/students para que las pruebas cambien los datos.
const http = require("node:http");

const EMAIL = process.env.STUB_EMAIL || "admin@arqui.local";
const PASSWORD = process.env.STUB_PASSWORD || "clave-de-prueba";
const TOKEN = "stub-" + Math.random().toString(36).slice(2);
let students = [];

function send(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.on("data", chunk => { raw += chunk; if (raw.length > 5e6) request.destroy(); });
    request.on("end", () => { try { resolve(JSON.parse(raw || "null")); } catch (e) { reject(e); } });
    request.on("error", reject);
  });
}

function validStudent(s) {
  return s && ["string", "number"].includes(typeof s.id) &&
    typeof s.firstName === "string" && typeof s.lastName === "string" &&
    ["active", "inactive"].includes(s.status);
}

http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  try {
    if (url.pathname === "/api" && request.method === "GET") return send(response, 200, { status: "ok" });

    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      const body = await readJson(request);
      if (body?.email !== EMAIL || body?.password !== PASSWORD) return send(response, 401, { message: "Unauthorized" });
      return send(response, 200, { access_token: TOKEN });
    }

    if (url.pathname === "/api/students" && request.method === "GET") {
      if (request.headers.authorization !== "Bearer " + TOKEN) return send(response, 401, { message: "Unauthorized" });
      return send(response, 200, students);
    }

    if (url.pathname === "/__stub/students" && request.method === "GET") return send(response, 200, students);

    if (url.pathname === "/__stub/students" && request.method === "PUT") {
      const body = await readJson(request);
      if (!Array.isArray(body) || !body.every(validStudent)) return send(response, 400, { error: "Lista invalida" });
      students = body;
      return send(response, 200, { students: students.length });
    }

    send(response, 404, { message: "Not Found" });
  } catch {
    send(response, 400, { error: "Solicitud invalida" });
  }
}).listen(Number(process.env.PORT || 3001), "0.0.0.0", () => {
  console.log(JSON.stringify({ service: "monolito-stub", message: "listening" }));
});
