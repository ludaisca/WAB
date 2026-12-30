import { Hono } from "hono";
import { z } from "zod";
import type { Bd } from "../bd.js";
import { cancelarDescarga, crearDescarga, DescargaEnCurso, reintentarDescarga } from "../limenka/descargas.js";
import type { Motor } from "../limenka/motor.js";
import { ahoraEnMexico, esDia } from "../tiempo.js";
import { leerCuerpo, validar } from "./comun.js";

const PRIMER_DIA = "2015-01-01";
const dia = z.string().refine(esDia, "Una de las fechas no es válida.").refine((d) => d >= PRIMER_DIA, "Limenka no tiene datos tan antiguos.");
const identificador = z.coerce.number().int().positive().max(2_147_483_647);

export function rutasDescargas(o: { bd: Bd; motor: Motor }): Hono {
  const { bd, motor } = o;
  const app = new Hono();

  app.get("/", async (c) => {
    const descargas = await bd`
      select d.id, d.origen, d.estado, d.desde::text, d.hasta::text, d.notas_desde::text, d.creado_en, d.iniciado_en, d.terminado_en,
        d.cancelar, d.consultas, d.ausentes, d.error,
        count(v.id)::int as tramos, count(v.id) filter (where v.estado = 'lista')::int as listos,
        count(v.id) filter (where v.estado = 'fallida')::int as fallidos,
        coalesce(sum(v.contactos), 0)::int as contactos, coalesce(sum(v.cotizaciones), 0)::int as cotizaciones,
        coalesce(sum(v.seguimientos), 0)::int as seguimientos, coalesce(sum(v.pedidos), 0)::int as pedidos
      from (select * from descargas order by id desc limit 15) d
      left join descarga_ventanas v on v.descarga_id = d.id
      group by d.id, d.origen, d.estado, d.desde, d.hasta, d.notas_desde, d.creado_en, d.iniciado_en, d.terminado_en, d.cancelar,
        d.consultas, d.ausentes, d.error
      order by d.id desc`;
    return c.json({ hoy: ahoraEnMexico().dia, descargas });
  });

  app.post("/", async (c) => {
    const d = await leerCuerpo(c, z.object({ desde: dia, hasta: dia, notasDesde: dia.nullable() }));
    const hoy = ahoraEnMexico().dia;
    if (d.desde > d.hasta) return c.json({ error: "La fecha inicial es posterior a la final." }, 400);
    if (d.hasta > hoy) return c.json({ error: "La fecha final no puede ser futura." }, 400);
    if (d.notasDesde && d.notasDesde > d.hasta) return c.json({ error: "Los seguimientos empiezan después de la fecha final." }, 400);
    const [conexion] = await bd`select 1 from conexion where token_cifrado is not null`;
    if (!conexion) return c.json({ error: "Primero guarda el token de Limenka." }, 409);
    const id = await crearDescarga(bd, { origen: "manual", ...d });
    motor.despertar();
    return c.json({ id }, 201);
  });

  app.post("/:id/cancelar", async (c) => {
    const ok = await cancelarDescarga(bd, validar(identificador, c.req.param("id")));
    motor.despertar();
    return ok ? c.json({ ok }) : c.json({ error: "Esa descarga ya terminó." }, 409);
  });

  app.post("/:id/reintentar", async (c) => {
    const ok = await reintentarDescarga(bd, validar(identificador, c.req.param("id")));
    motor.despertar();
    return ok ? c.json({ ok }) : c.json({ error: "Solo se puede reanudar la descarga más reciente, y solo si quedó incompleta." }, 409);
  });

  // Qué hay guardado por mes y qué tramos faltan de la descarga viva. Contar
  // todo cuesta, así que se reutiliza unos segundos.
  let guardado: { hasta: number; valor: Promise<unknown> } | undefined;
  app.get("/cobertura", async (c) => {
    if (!guardado || guardado.hasta < Date.now()) {
      const valor = cobertura(bd);
      guardado = { hasta: Date.now() + 8000, valor };
      valor.catch(() => { guardado = undefined; });
    }
    return c.json(await guardado.valor);
  });

  app.onError((error, c) => {
    if (error instanceof DescargaEnCurso) return c.json({ error: error.message }, 409);
    throw error;
  });
  return app;
}

async function cobertura(bd: Bd) {
  const porMes = (tabla: string, columna: string) => bd<{ mes: string; n: number }[]>`
    select to_char(${bd(columna)} at time zone 'America/Mexico_City', 'YYYY-MM') as mes, count(*)::int as n
    from ${bd(tabla)} where ${bd(columna)} is not null and not ausente group by 1`;
  const [contactos, cotizaciones, seguimientos, pedidos, notas, vivos] = await Promise.all([
    porMes("contactos", "creado_en"), porMes("cotizaciones", "fecha"), porMes("seguimientos", "fecha"), porMes("pedidos", "creado_en"),
    bd<{ mes: string; n: number }[]>`
      select to_char(dia, 'YYYY-MM') as mes, count(distinct dia)::int as n
      from descarga_ventanas v, generate_series(v.desde, v.hasta, interval '1 day') dia
      where v.con_notas and v.estado = 'lista' group by 1`,
    bd<{ mes: string; pendientes: number; fallidos: number }[]>`
      select to_char(v.desde, 'YYYY-MM') as mes, count(*) filter (where v.estado = 'pendiente')::int as pendientes,
        count(*) filter (where v.estado = 'fallida')::int as fallidos
      from descarga_ventanas v join descargas d on d.id = v.descarga_id
      where d.id = (select max(id) from descargas) group by 1`,
  ]);
  const meses = new Map<string, Record<string, number>>();
  const poner = (mes: string, campo: string, n: number) => meses.set(mes, { ...meses.get(mes), [campo]: n });
  for (const [campo, filas] of Object.entries({ contactos, cotizaciones, seguimientos, pedidos, diasNotas: notas })) {
    for (const f of filas) poner(f.mes, campo, f.n);
  }
  for (const f of vivos) {
    poner(f.mes, "pendientes", f.pendientes);
    poner(f.mes, "fallidos", f.fallidos);
  }
  const suma = (filas: readonly { n: number }[]) => filas.reduce((a, f) => a + f.n, 0);
  return {
    totales: { contactos: suma(contactos), cotizaciones: suma(cotizaciones), seguimientos: suma(seguimientos), pedidos: suma(pedidos) },
    meses: Object.fromEntries([...meses].sort(([a], [b]) => a.localeCompare(b))),
  };
}
