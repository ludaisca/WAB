import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { montar } from "./apoyo.js";
import { inventar } from "./limenka-falso.js";

let m: Awaited<ReturnType<typeof montar>>;
before(async () => {
  m = await montar(inventar("2026-11-01", "2026-12-28", { contactos: 400, seguimientos: 900 }));
});
after(() => m.cerrar());

test("sin sesión no se ve ni se cambia nada", async () => {
  m.olvidarSesion();
  for (const [metodo, ruta] of [
    ["GET", "/api/conexion"], ["PUT", "/api/conexion/token"], ["PUT", "/api/conexion/automatica"], ["GET", "/api/descargas"], ["POST", "/api/descargas"],
    ["GET", "/api/descargas/cobertura"], ["POST", "/api/descargas/1/cancelar"], ["POST", "/api/descargas/1/reintentar"], ["GET", "/api/datos/contactos"],
    ["GET", "/api/datos/opciones"], ["GET", "/api/datos/contacto/c1"], ["GET", "/api/lo-que-sea"],
  ] as const) {
    assert.equal((await m.pedir(metodo, ruta)).estado, 401, `${metodo} ${ruta}`);
  }
  assert.equal((await m.pedir("GET", "/api/conexion", undefined, { cookie: "sesion=inventada" })).estado, 401);
  assert.equal((await m.pedir("GET", "/salud")).estado, 200);
});

test("la entrada exige la contraseña y frena a quien insiste", async () => {
  const malo = (ip: string) => m.pedir("POST", "/api/sesion", { usuario: "admin@prueba.mx", clave: "no" }, { "x-forwarded-for": ip });
  for (let i = 0; i < 5; i++) assert.equal((await malo(`9.9.9.${i}, 1.1.1.1`)).estado, 401);
  assert.equal((await malo("8.8.8.8, 1.1.1.1")).estado, 429, "inventar el principio de la cabecera no evita el freno");
  assert.equal((await malo("2.2.2.2")).estado, 401);
  assert.equal((await m.pedir("POST", "/api/sesion", { usuario: "admin@prueba.mx", clave: m.config.adminClave }, { origin: "https://otro.sitio" })).estado, 403);
  const r = await m.entrar();
  assert.equal(r.estado, 200);
  const galleta = r.cabeceras.get("set-cookie")!;
  for (const parte of ["HttpOnly", "Secure", "SameSite=Lax"]) assert.ok(galleta.includes(parte), parte);
  assert.equal((await m.pedir("GET", "/api/conexion")).estado, 200);
});

test("el token se prueba, se cifra y nunca se devuelve", async () => {
  assert.equal((await m.pedir("POST", "/api/descargas", { desde: "2026-11-01", hasta: "2026-12-28", notasDesde: null })).estado, 409, "sin token no hay descarga");
  assert.equal((await m.pedir("PUT", "/api/conexion/token", { token: "un-token-que-no-sirve-000" })).estado, 422);
  assert.equal((await m.pedir("PUT", "/api/conexion/token", { token: "corto" })).estado, 400);
  const r = await m.pedir("PUT", "/api/conexion/token", { token: `  Bearer ${m.limenka.token}\n` });
  assert.equal(r.estado, 200, r.texto);
  assert.deepEqual(r.json.esferas, ["esfera norte", "esfera sur"]);
  assert.equal(r.json.usuario, "Usuario de prueba");
  assert.ok(!r.texto.includes(m.limenka.token) && !("token_cifrado" in r.json));
  const [c] = await m.bd`select token_cifrado from conexion`;
  assert.ok(!c!.token_cifrado.includes(m.limenka.token));
});

test("descarga desde la pantalla y consulta las tablas", async () => {
  for (const malo of [{ desde: "2026-12-28", hasta: "2026-11-01", notasDesde: null }, { desde: "2026-11-01", hasta: "2999-01-01", notasDesde: null }, { desde: "2026-02-30", hasta: "2026-12-01", notasDesde: null }]) {
    assert.equal((await m.pedir("POST", "/api/descargas", malo)).estado, 400);
  }
  const r = await m.pedir("POST", "/api/descargas", { desde: "2026-11-01", hasta: "2026-12-28", notasDesde: "2026-11-01" });
  assert.equal(r.estado, 201, r.texto);
  await m.motor.esperar();
  const { descargas } = (await m.pedir("GET", "/api/descargas")).json;
  assert.equal(descargas[0].estado, "terminada", descargas[0].error);
  assert.equal(descargas[0].contactos, 400);
  assert.equal(descargas[0].seguimientos, 900);
  const cobertura = (await m.pedir("GET", "/api/descargas/cobertura")).json;
  assert.deepEqual(cobertura.totales, { contactos: 400, cotizaciones: 200, seguimientos: 900, pedidos: 40 });
  assert.equal(cobertura.meses["2026-11"].diasNotas, 30);

  const ver = async (q: string) => {
    const x = await m.pedir("GET", `/api/datos/${q}`);
    assert.equal(x.estado, 200, `${q}: ${x.texto}`);
    return x.json;
  };
  const pagina1 = await ver("contactos?porPagina=50");
  const pagina2 = await ver("contactos?porPagina=50&pagina=2");
  assert.equal(pagina1.total, 400);
  assert.equal(new Set([...pagina1.filas, ...pagina2.filas].map((f: { id: string }) => f.id)).size, 100);
  assert.equal((await ver("contactos?esfera=esfera%20sur")).total, 200);
  assert.equal((await ver("contactos?tipo=cliente")).total, 40);
  assert.equal((await ver("contactos?tipo=cliente")).total + (await ver("contactos?tipo=oportunidad")).total + (await ver("contactos?tipo=lead")).total, 400);
  assert.equal((await ver("contactos?texto=persona%20123")).total, 1);
  assert.equal((await ver("contactos?texto=%2B52%201%2055%201000%200123")).total, 1);
  assert.equal((await ver("contactos?texto=%25")).total, 0, "un % se busca tal cual");
  assert.equal((await ver("cotizaciones?texto=COT-7&estatus=abierta")).filas[0].contacto.startsWith("Persona"), true);
  assert.equal((await ver("cotizaciones?categoria=ARCO%20EN%20C")).total, 200);
  assert.equal((await ver("pedidos?tipo=demo")).total, 20);
  assert.equal((await ver("seguimientos?canal=Llamada&desde=2026-12-01&hasta=2026-12-28")).filas.every((f: { canal: string }) => f.canal === "Llamada"), true);
  assert.equal((await ver("ejecutivos")).total, 4);
  for (const t of ["contactos", "cotizaciones", "pedidos", "ejecutivos", "seguimientos"]) for (const o of ["nombre", "folio", "fase", "esfera", "ejecutivo", "fecha", "aprobado", "id;drop"]) await ver(`${t}?orden=${encodeURIComponent(o)}&dir=asc`);
  assert.equal((await m.pedir("GET", "/api/datos/sesiones")).estado, 404);
  assert.equal((await m.pedir("GET", "/api/datos/constructor")).estado, 404);
  assert.equal((await m.pedir("GET", "/api/datos/contactos?desde=ayer")).estado, 400);

  const detalle = (await m.pedir("GET", "/api/datos/contacto/c2")).json;
  assert.equal(detalle.contacto.nombre, "Persona 2");
  assert.equal(detalle.cotizaciones.length, 1);
  assert.equal(detalle.pedidos.length, 1);
  assert.ok(detalle.seguimientos.length >= 2 && detalle.totalSeguimientos === detalle.seguimientos.length);
  assert.ok(!detalle.seguimientos[0].observaciones.includes("\u0000"));
  assert.equal((await m.pedir("GET", "/api/datos/contacto/nadie")).estado, 404);
  assert.deepEqual((await m.pedir("GET", "/api/datos/opciones")).json.contactos.esfera, ["esfera norte", "esfera sur"]);
});

test("salir cierra la sesión también en el servidor", async () => {
  const vieja = m.galleta();
  assert.equal((await m.pedir("DELETE", "/api/sesion")).estado, 200);
  assert.equal((await m.pedir("GET", "/api/conexion", undefined, { cookie: vieja })).estado, 401);
});
