// Prepara datos del experimento E1 usando la API real de Jeroky (no se
// modifica el monolito). Se ejecuta dentro de cna-arqui-backend-1, igual que
// cna/pruebas/editar-alumnos.cjs; credenciales y token nunca se imprimen.
//   ACCION=contar                        -> {"total": n}
//   ACCION=crear  CANTIDAD=n             -> crea n alumnos "E1 Alumno NNN"
//   ACCION=editar CANTIDAD=n SUFIJO=txt  -> cambia lastName de n alumnos E1
(async () => {
  try {
    const base = "http://127.0.0.1:3001/api";
    const login = await fetch(base + "/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.LAB_EMAIL, password: process.env.LAB_PASSWORD }),
      signal: AbortSignal.timeout(10000),
    });
    if (!login.ok) throw new Error("login");
    const { access_token } = await login.json();
    if (!access_token) throw new Error("token");
    async function call(path, method = "GET", body) {
      const r = await fetch(base + path, {
        method,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + access_token },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error(`${method} ${path} -> HTTP ${r.status}`);
      return r.json();
    }

    const accion = process.env.ACCION;
    const cantidad = Number(process.env.CANTIDAD || 0);
    const existentes = await call("/students");

    if (accion === "contar") {
      console.log(JSON.stringify({ total: existentes.length }));
    } else if (accion === "crear") {
      if (!Number.isSafeInteger(cantidad) || cantidad < 1 || cantidad > 500) throw new Error("CANTIDAD");
      const marca = Date.now();
      const creados = [];
      for (let i = 0; i < cantidad; i++) {
        const row = await call("/students", "POST", {
          firstName: "E1 Alumno " + String(existentes.length + i + 1).padStart(3, "0"),
          lastName: "Inicial",
          ci: String(marca).slice(-7) + String(i).padStart(3, "0"),
          birthDate: "2000-01-01",
          biometricConsent: false,
        });
        creados.push(row.id);
      }
      console.log(JSON.stringify({ creados: creados.length }));
    } else if (accion === "editar") {
      const sufijo = String(process.env.SUFIJO || "");
      if (!/^[A-Za-z0-9 :-]{1,40}$/.test(sufijo) || cantidad < 1) throw new Error("SUFIJO o CANTIDAD");
      const e1 = existentes.filter(s => String(s.firstName).startsWith("E1 Alumno")).slice(0, cantidad);
      const editados = [];
      for (const s of e1) {
        const row = await call("/students/" + s.id, "PATCH", { lastName: sufijo });
        editados.push({ id: row.id, nombre: `${row.firstName} ${row.lastName}` });
      }
      console.log(JSON.stringify({ editados }));
    } else {
      throw new Error("ACCION");
    }
  } catch (error) {
    console.error("Falló la preparación de datos del E1: " + error.message);
    process.exitCode = 1;
  }
})();
