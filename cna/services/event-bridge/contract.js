const fs = require("node:fs");

// Validador del sobre de eventos (cna/contracts/event-envelope.schema.json).
function buildValidator(schemaPath = process.env.ENVELOPE_SCHEMA || "/contracts/event-envelope.schema.json") {
  const Ajv2020 = require("ajv/dist/2020");
  const addFormats = require("ajv-formats");
  const ajv = new Ajv2020();
  addFormats(ajv);
  return ajv.compile(JSON.parse(fs.readFileSync(schemaPath, "utf8")));
}

module.exports = { buildValidator };
