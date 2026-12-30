import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { cancelarDescarga, crearDescarga, DescargaEnCurso, reintentarDescarga } from "../servidor/limenka/descargas.js";
import { montar } from "./apoyo.js";
import { inventar } from "./limenka-falso.js";

let m: Awaited<ReturnType<typeof montar>>;
beforeEach(async () => {
  m = await montar(inventar("2026-09-05", "2026-12-28", { contactos: 3000, seguimientos: 4000 }));
  await m.conectarToken();
});
afterEach(() => m.cerrar());

const PERIODO = { origen: "manual", desde: "2026-09-01", hasta: "2026-12-30", notasDesde: "2026-12-01" } as const;
const correr = async (motor = m.motor) => {
  motor.despertar();
  await motor.esperar();
};

test("baja todo una sola vez, aunque se repita la descarga", async () => {
  await crearDescarga(m.bd, PERIODO);
  await correr();
  const d = await m.ultima();
  assert.equal(d.estado, "terminada", d.error);
  assert.equal(d.consultas, m.limenka.consultas);
  assert.ok(m.limenka.simultaneasMax <= 4, `llegó a ${m.limenka.simultaneasMax} consultas simultáneas`);
  assert.deepEqual(await m.cuenta("contactos"), { n: 3000, ausentes: 0 });
  assert.deepEqual(await m.cuenta("cotizaciones"), { n: 1500, ausentes: 0 });
  assert.deepEqual(await m.cuenta("pedidos"), { n: 300, ausentes: 0 });
  const esperadas = m.limenka.datos.seguimientos.filter((s) => (s.fecha as string) >= "2026-12-01T06:00").length;
  assert.deepEqual(await m.cuenta("seguimientos"), { n: esperadas, ausentes: 0 });

  const original = m.limenka.datos.contactos[7]!;
  original.fase = "cliente nuevo";
  await crearDescarga(m.bd, PERIODO);
  await correr();
  assert.equal((await m.ultima()).estado, "terminada");
  assert.equal((await m.cuenta("contactos")).n, 3000);
  const [c] = await m.bd`select fase, telefono, telefono_digitos, esfera from contactos where id = 'c7'`;
  assert.deepEqual({ ...c }, { fase: "cliente nuevo", telefono: "5510000007", telefono_digitos: "5510000007", esfera: "esfera sur" });
  const [q] = await m.bd`select categorias, productos, contacto_id from cotizaciones where id = 'q3'`;
  assert.deepEqual({ ...q }, { categorias: ["ARCO EN C"], productos: [{ sku: "ARC-1", producto: "Arco de prueba", categoria: "ARCO EN C", cantidad: 1 }], contacto_id: "c6" });
});

test("marca lo que ya no viene, y lo recupera si vuelve", async () => {
  await crearDescarga(m.bd, PERIODO);
  await correr();
  const quitados = m.limenka.datos.contactos.splice(100, 5);
  await crearDescarga(m.bd, PERIODO);
  await correr();
  assert.equal((await m.ultima()).ausentes, 5);
  assert.deepEqual(await m.cuenta("contactos"), { n: 3000, ausentes: 5 });
  m.limenka.datos.contactos.push(...quitados);
  await crearDescarga(m.bd, PERIODO);
  await correr();
  assert.equal((await m.cuenta("contactos")).ausentes, 0);
});

test("una esfera que el token dejó de ver no se da por ausente", async () => {
  await crearDescarga(m.bd, PERIODO);
  await correr();
  for (const k of ["contactos", "cotizaciones", "seguimientos", "pedidos", "ejecutivos"] as const) {
    m.limenka.datos[k] = m.limenka.datos[k].filter((f) => f.grupo !== "esfera sur");
  }
  await crearDescarga(m.bd, PERIODO);
  await correr();
  assert.equal((await m.ultima()).estado, "terminada");
  assert.equal((await m.cuenta("contactos")).ausentes, 0);
});

test("un periodo que falla no detiene a los demás y se puede reintentar", async () => {
  m.limenka.falla = (q) => (q.get("desde") === "2026-10-01" ? 502 : undefined);
  const id = await crearDescarga(m.bd, PERIODO);
  await correr();
  let d = await m.ultima();
  assert.equal(d.estado, "con_fallas");
  assert.match(d.error, /Un periodo/);
  assert.equal(d.ausentes, null, "con huecos no se puede saber qué falta");
  assert.ok((await m.cuenta("contactos")).n < 3000);

  m.limenka.falla = () => undefined;
  m.limenka.consultas = 0;
  assert.ok(await reintentarDescarga(m.bd, id));
  await correr();
  d = await m.ultima();
  assert.equal(d.estado, "terminada");
  assert.ok(m.limenka.consultas <= 4, `solo debía repetir octubre, hizo ${m.limenka.consultas}`);
  assert.equal((await m.cuenta("contactos")).n, 3000);
});

test("se recupera de un tropiezo pasajero sin dejar huecos", async () => {
  let n = 0;
  m.limenka.falla = () => (++n % 5 === 0 ? 503 : undefined);
  await crearDescarga(m.bd, PERIODO);
  await correr();
  assert.equal((await m.ultima()).estado, "terminada");
  assert.equal((await m.cuenta("contactos")).n, 3000);
});

test("si Limenka está caído se detiene pronto en vez de insistir", async () => {
  m.limenka.falla = (q) => (q.get("desde") === "2026-12-30" && q.get("hasta") === "2026-12-30" ? undefined : 500);
  await crearDescarga(m.bd, { ...PERIODO, desde: "2019-01-01" });
  await correr();
  const d = await m.ultima();
  assert.equal(d.estado, "fallida");
  assert.match(d.error, /fallas seguidas/);
  assert.ok(m.limenka.consultas < 40, `hizo ${m.limenka.consultas} consultas`);
});

test("un token vencido detiene todo y lo explica", async () => {
  m.limenka.token = "otro-token";
  await crearDescarga(m.bd, PERIODO);
  await correr();
  const d = await m.ultima();
  assert.equal(d.estado, "fallida");
  assert.match(d.error, /rechazó el token/);
  assert.equal(m.limenka.consultas, 1);
  assert.match((await m.bd`select problema from conexion`)[0]!.problema, /rechazó el token/);
});

test("si el contenedor se apaga a la mitad, el siguiente continúa donde iba", async () => {
  m.limenka.demora = 15;
  await crearDescarga(m.bd, PERIODO);
  m.motor.despertar();
  while ((await m.bd`select 1 from descarga_ventanas where estado = 'lista'`).length < 3) await new Promise((r) => setTimeout(r, 5));
  await m.motor.detener();
  assert.equal((await m.ultima()).estado, "en_curso");
  const antes = (await m.bd`select count(*)::int as n from descarga_ventanas where estado = 'lista'`)[0]!.n as number;
  const marcas = await m.bd`select id, terminado_en from descarga_ventanas where estado = 'lista'`;
  assert.ok(antes >= 3 && antes < 13);

  m.limenka.demora = 0;
  const otro = m.nuevoMotor();
  await correr(otro);
  await otro.detener();
  assert.equal((await m.ultima()).estado, "terminada");
  assert.equal((await m.cuenta("contactos")).n, 3000);
  for (const v of marcas) {
    const [x] = await m.bd`select terminado_en from descarga_ventanas where id = ${v.id}`;
    assert.deepEqual(x!.terminado_en, v.terminado_en, "un tramo ya listo no se repite");
  }
});

test("dos contenedores a la vez no hacen la misma descarga", async () => {
  m.limenka.demora = 10;
  await crearDescarga(m.bd, PERIODO);
  const otro = m.nuevoMotor();
  m.motor.despertar();
  otro.despertar();
  await Promise.all([m.motor.esperar(), otro.esperar()]);
  await otro.detener();
  const d = await m.ultima();
  assert.equal(d.estado, "terminada");
  assert.equal(d.consultas, m.limenka.consultas);
  assert.ok(m.limenka.simultaneasMax <= 4);
});

test("solo una descarga a la vez, y se puede cancelar", async () => {
  m.limenka.demora = 20;
  const id = await crearDescarga(m.bd, PERIODO);
  await assert.rejects(crearDescarga(m.bd, PERIODO), DescargaEnCurso);
  m.motor.despertar();
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(await cancelarDescarga(m.bd, id));
  await m.motor.esperar();
  assert.equal((await m.ultima()).estado, "cancelada");
  assert.ok(m.limenka.consultas < 15);
  assert.equal(await cancelarDescarga(m.bd, id), false);
});

test("la descarga automática corre una vez al día, a su hora", async () => {
  await m.bd`update conexion set auto_activa = true, auto_hora = 4, auto_desde = '2026-09-01', auto_dias_notas = 10`;
  const total = async () => (await m.bd`select count(*)::int as n from descargas`)[0]!.n as number;
  await m.motor.programarAutomatica(new Date("2026-12-30T09:59:00Z"));
  assert.equal(await total(), 0, "a las 3:59 todavía no");
  await m.motor.programarAutomatica(new Date("2026-12-30T21:00:00Z"));
  assert.equal(await total(), 0, "a las 15:00 ya no: no debe arrancar por sorpresa");
  await m.motor.programarAutomatica(new Date("2026-12-30T10:00:00Z"));
  await m.motor.programarAutomatica(new Date("2026-12-30T10:01:00Z"));
  assert.equal(await total(), 1);
  await correr();
  await m.motor.programarAutomatica(new Date("2026-12-30T11:00:00Z"));
  assert.equal(await total(), 1, "ya corrió hoy");
  const d = await m.ultima();
  assert.equal(d.origen, "automatica");
  assert.equal(d.notas_desde.toISOString().slice(0, 10), "2026-12-20");
  await m.motor.programarAutomatica(new Date("2026-12-31T10:00:00Z"));
  assert.equal(await total(), 2);
});
