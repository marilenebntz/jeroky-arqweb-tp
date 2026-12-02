// Arma resultados/verificacion.json: un objeto por requisito R1–R5.
// Un requisito sin resultado (porque su prueba no llegó a correr) es "falla".
const fs = require("node:fs");
const [input, output] = process.argv.slice(2);

let recorded = [];
try { recorded = JSON.parse(fs.readFileSync(input, "utf8")); } catch {}
const byId = new Map(recorded.map(r => [r.id, r]));

const verificacion = ["R1", "R2", "R3", "R4", "R5"].map(id => byId.get(id) || {
  id,
  resultado: "falla",
  detalle: "La prueba no llegó a ejecutarse o no registró resultado",
});

fs.writeFileSync(output, JSON.stringify(verificacion, null, 2) + "\n");
for (const r of verificacion) console.log(`${r.id}: ${r.resultado} - ${r.detalle}`);
