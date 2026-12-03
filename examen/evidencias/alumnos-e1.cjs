// Prepara datos del experimento E1 usando la API real de Jeroky (no se
// modifica el monolito). Se ejecuta dentro de cna-arqui-backend-1, igual que
// cna/pruebas/editar-alumnos.cjs; credenciales y token nunca se imprimen.
//   ACCION=contar                        -> {"total": n}
//   ACCION=crear  CANTIDAD=n             -> crea n alumnos ficticios (CI 770...)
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
      if (!r.ok) {
        const detalle = (await r.text()).replace(/\s+/g, " ").slice(0, 300);
        throw new Error(`${method} ${path} -> HTTP ${r.status}: ${detalle}`);
      }
      return r.json();
    }

    // Alumnos ficticios de la academia, solo con letras (Jeroky no acepta
    // números en nombres). 20 nombres x 12 apellidos = 240 combinaciones.
    const NOMBRES = ["Valentina", "Camila", "Luana", "Abigail", "Sofia", "Milagros", "Fiorella",
      "Aitana", "Renata", "Belen", "Mateo", "Thiago", "Joaquin", "Lautaro", "Santino",
      "Bruno", "Gael", "Iker", "Dylan", "Emiliano"];
    const APELLIDOS = ["Benitez", "Gimenez", "Aquino", "Ortiz", "Villalba", "Riveros",
      "Cabanas", "Duarte", "Insfran", "Galeano", "Ayala", "Recalde"];
    const nombre = n => ({
      firstName: NOMBRES[n % NOMBRES.length],
      lastName: APELLIDOS[Math.floor(n / NOMBRES.length) % APELLIDOS.length],
    });
    // Los alumnos del experimento se reconocen por su CI ficticia: empieza con 770.
    const esDelExperimento = s => String(s.ci ?? "").startsWith("770");
    const accion = process.env.ACCION;
    const cantidad = Number(process.env.CANTIDAD || 0);
    const existentes = await call("/students");

    if (accion === "contar") {
      console.log(JSON.stringify({ total: existentes.length }));
    } else if (accion === "crear") {
      if (!Number.isSafeInteger(cantidad) || cantidad < 1 || cantidad > 500) throw new Error("CANTIDAD");
      const marca = String(Date.now()).slice(-4);
      const previos = existentes.filter(esDelExperimento).length;
      const creados = [];
      for (let i = 0; i < cantidad; i++) {
        const row = await call("/students", "POST", {
          ...nombre(previos + i),
          ci: "770" + marca + String(i).padStart(3, "0"),
          birthDate: "2000-01-01",
          biometricConsent: false,
        });
          creados.push(`${row.firstName} ${row.lastName}`);
      }
      console.log(JSON.stringify({ creados: creados.length, ejemplos: creados.slice(0, 5) }));
    } else if (accion === "editar") {
      const sufijo = String(process.env.SUFIJO || "");
      if (!/^[A-Za-z ]{1,40}$/.test(sufijo) || cantidad < 1) throw new Error("SUFIJO o CANTIDAD");
      const e1 = existentes.filter(esDelExperimento).slice(0, cantidad);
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
