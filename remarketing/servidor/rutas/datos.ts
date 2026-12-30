import { Hono } from "hono";
import type { Fragment } from "postgres";
import { z } from "zod";
import type { Bd } from "../bd.js";
import { esDia } from "../tiempo.js";
import { validar } from "./comun.js";

const ZONA = "America/Mexico_City";
const opcion = z.string().max(200).optional().transform((v) => v || undefined);
const dia = z.string().optional().transform((v) => v || undefined).refine((v) => v === undefined || esDia(v), "Una de las fechas no es válida.");

const consulta = z.object({
  pagina: z.coerce.number().int().min(1).max(100_000).default(1),
  porPagina: z.coerce.number().int().min(10).max(200).default(50),
  orden: opcion,
  dir: z.enum(["asc", "desc"]).optional(),
  texto: z.string().max(100).optional().transform((v) => v?.trim() || undefined),
  esfera: opcion, fase: opcion, categoria: opcion, ejecutivo: opcion, canal: opcion, estatus: opcion, tipo: opcion, perfil: opcion,
  desde: dia, hasta: dia,
  ausentes: z.enum(["si"]).optional(),
});
type Consulta = z.output<typeof consulta>;

interface Tabla {
  campos: (bd: Bd) => Fragment;
  /** Trae el nombre y teléfono del contacto (como `c`). */
  conContacto: boolean;
  fecha: string | null;
  orden: Record<string, string>;
  porOmision: [string, "asc" | "desc"];
  /** Filtro de la interfaz -> columna de igualdad exacta. */
  iguales: Partial<Record<keyof Consulta, string>>;
  extra?: (bd: Bd, q: Consulta) => Fragment[];
  buscar: (bd: Bd, patron: string, digitos: string | null) => Fragment;
  tieneAusentes: boolean;
}

const contactoDe = (bd: Bd, patron: string, digitos: string | null) => bd`
  t.contacto_id in (select id from contactos where ${digitos ? bd`telefono_digitos like ${digitos}` : bd`nombre ilike ${patron}`})`;

const TABLAS: Record<string, Tabla> = {
  contactos: {
    campos: (bd) => bd`t.id, t.nombre, t.telefono, t.telefono_alterno, t.es_cliente, t.es_oportunidad, t.fase, t.categoria, t.perfil,
      t.linea, t.esfera, t.ejecutivo, t.creado_en, t.ausente`,
    conContacto: false,
    fecha: "creado_en",
    orden: { nombre: "nombre", fase: "fase", categoria: "categoria", esfera: "esfera", ejecutivo: "ejecutivo", fecha: "creado_en" },
    porOmision: ["fecha", "desc"],
    iguales: { esfera: "esfera", fase: "fase", categoria: "categoria", ejecutivo: "ejecutivo", perfil: "perfil" },
    extra: (bd, q) =>
      q.tipo === "cliente" ? [bd`t.es_cliente`]
      : q.tipo === "oportunidad" ? [bd`t.es_oportunidad and not t.es_cliente`]
      : q.tipo === "lead" ? [bd`not t.es_oportunidad and not t.es_cliente`]
      : [],
    buscar: (bd, patron, digitos) => (digitos ? bd`t.telefono_digitos like ${digitos}` : bd`t.nombre ilike ${patron}`),
    tieneAusentes: true,
  },
  cotizaciones: {
    campos: (bd) => bd`t.id, t.folio, t.contacto_id, c.nombre as contacto, c.telefono, t.fase, t.categorias, t.productos, t.cerrada, t.descartada,
      t.estado, t.esfera, t.ejecutivo, t.fecha, t.ausente`,
    conContacto: true,
    fecha: "fecha",
    orden: { folio: "folio", fase: "fase", esfera: "esfera", ejecutivo: "ejecutivo", fecha: "fecha" },
    porOmision: ["fecha", "desc"],
    iguales: { esfera: "esfera", fase: "fase", ejecutivo: "ejecutivo" },
    extra: (bd, q) => [
      ...(q.categoria ? [bd`t.categorias @> ${[q.categoria]}::text[]`] : []),
      ...(q.estatus === "abierta" ? [bd`not t.cerrada and not t.descartada`] : []),
      ...(q.estatus === "cerrada" ? [bd`t.cerrada`] : []),
      ...(q.estatus === "descartada" ? [bd`t.descartada`] : []),
    ],
    buscar: (bd, patron, digitos) => bd`(t.folio ilike ${patron} or ${contactoDe(bd, patron, digitos)})`,
    tieneAusentes: true,
  },
  seguimientos: {
    campos: (bd) => bd`t.id, t.contacto_id, c.nombre as contacto, c.telefono, t.canal, t.motivo, t.observaciones, t.esfera, t.ejecutivo, t.fecha, t.ausente`,
    conContacto: true,
    fecha: "fecha",
    orden: { fecha: "fecha" },
    porOmision: ["fecha", "desc"],
    iguales: { esfera: "esfera", canal: "canal", ejecutivo: "ejecutivo" },
    buscar: (bd, patron, digitos) => contactoDe(bd, patron, digitos),
    tieneAusentes: true,
  },
  pedidos: {
    campos: (bd) => bd`t.id, t.folio, t.contacto_id, c.nombre as contacto, c.telefono, t.estatus, t.estatus_salida, t.es_demo, t.categorias,
      t.esfera, t.ejecutivo, t.creado_en, t.aprobado_en, t.ausente`,
    conContacto: true,
    fecha: "creado_en",
    orden: { folio: "folio", estatus: "estatus", salida: "estatus_salida", esfera: "esfera", ejecutivo: "ejecutivo", fecha: "creado_en", aprobado: "aprobado_en" },
    porOmision: ["fecha", "desc"],
    iguales: { esfera: "esfera", estatus: "estatus", ejecutivo: "ejecutivo" },
    extra: (bd, q) => [
      ...(q.categoria ? [bd`t.categorias @> ${[q.categoria]}::text[]`] : []),
      ...(q.tipo === "demo" ? [bd`t.es_demo`] : []),
      ...(q.tipo === "venta" ? [bd`not t.es_demo`] : []),
    ],
    buscar: (bd, patron, digitos) => bd`(t.folio ilike ${patron} or ${contactoDe(bd, patron, digitos)})`,
    tieneAusentes: true,
  },
  ejecutivos: {
    campos: (bd) => bd`t.id, t.nombre, t.rol, t.activo, t.esfera`,
    conContacto: false,
    fecha: null,
    orden: { nombre: "nombre", esfera: "esfera", rol: "rol" },
    porOmision: ["nombre", "asc"],
    iguales: { esfera: "esfera" },
    buscar: (bd, patron) => bd`t.nombre ilike ${patron}`,
    tieneAusentes: false,
  },
};

const escapar = (t: string) => t.replace(/[\\%_]/g, "\\$&");

// "55 1234-5678" es un teléfono; "ECO2 5" o "MART-1675" no lo son.
export function digitosDeTelefono(texto: string): string | null {
  if (!/^[\d\s()+.-]+$/.test(texto)) return null;
  let d = texto.replace(/\D/g, "");
  if (d.length === 13 && d.startsWith("521")) d = d.slice(3);
  else if (d.length === 12 && d.startsWith("52")) d = d.slice(2);
  return d.length >= 4 ? `%${d}%` : null;
}

export function rutasDatos({ bd }: { bd: Bd }): Hono {
  const app = new Hono();

  // Un contacto con todo lo que se sabe de él.
  app.get("/contacto/:id", async (c) => {
    const id = c.req.param("id");
    const [contacto] = await bd`
      select id, nombre, telefono, telefono_alterno, es_cliente, es_oportunidad, fase, categoria, perfil, linea, esfera, ejecutivo,
        creado_en, ausente
      from contactos where id = ${id}`;
    if (!contacto) return c.json({ error: "Ese contacto no está en lo descargado." }, 404);
    const [cotizaciones, pedidos, seguimientos, cuenta] = await Promise.all([
      bd`select id, folio, fase, categorias, productos, cerrada, descartada, ejecutivo, esfera, fecha from cotizaciones
        where contacto_id = ${id} and not ausente order by fecha desc nulls last limit 50`,
      bd`select id, folio, estatus, estatus_salida, es_demo, categorias, creado_en, aprobado_en from pedidos
        where contacto_id = ${id} and not ausente order by creado_en desc nulls last limit 50`,
      bd`select id, fecha, canal, motivo, observaciones, ejecutivo from seguimientos
        where contacto_id = ${id} and not ausente order by fecha desc nulls last limit 100`,
      bd<{ n: number }[]>`select count(*)::int as n from seguimientos where contacto_id = ${id} and not ausente`,
    ]);
    return c.json({ contacto, cotizaciones, pedidos, seguimientos, totalSeguimientos: cuenta[0]!.n });
  });

  // Valores que ofrecen los filtros. Cambian solo con una descarga.
  let opciones: { hasta: number; valor: Promise<unknown> } | undefined;
  app.get("/opciones", async (c) => {
    if (!opciones || opciones.hasta < Date.now()) {
      const valor = leerOpciones(bd);
      opciones = { hasta: Date.now() + 60_000, valor };
      valor.catch(() => { opciones = undefined; });
    }
    return c.json(await opciones.valor);
  });

  app.get("/:tabla", async (c) => {
    const tabla = Object.hasOwn(TABLAS, c.req.param("tabla")) ? TABLAS[c.req.param("tabla")] : undefined;
    if (!tabla) return c.json({ error: "No existe esa tabla." }, 404);
    const q = validar(consulta, c.req.query());

    const filtros: Fragment[] = [];
    if (tabla.tieneAusentes) filtros.push(q.ausentes ? bd`t.ausente` : bd`not t.ausente`);
    for (const [filtro, columna] of Object.entries(tabla.iguales)) {
      const valor = q[filtro as keyof Consulta];
      if (typeof valor === "string") filtros.push(bd`${bd(`t.${columna}`)} = ${valor}`);
    }
    if (tabla.fecha && q.desde) filtros.push(bd`${bd(`t.${tabla.fecha}`)} >= (${q.desde}::date::timestamp at time zone ${ZONA}::text)`);
    if (tabla.fecha && q.hasta) filtros.push(bd`${bd(`t.${tabla.fecha}`)} < ((${q.hasta}::date + 1)::timestamp at time zone ${ZONA}::text)`);
    if (q.texto) filtros.push(tabla.buscar(bd, `%${escapar(q.texto)}%`, digitosDeTelefono(q.texto)));
    if (tabla.extra) filtros.push(...tabla.extra(bd, q));
    const donde = filtros.length ? filtros.reduce((a, f) => bd`${a} and ${f}`) : bd`true`;

    const orden = q.orden && Object.hasOwn(tabla.orden, q.orden) ? q.orden : tabla.porOmision[0];
    const dir = (q.orden === orden ? q.dir : undefined) ?? (orden === tabla.porOmision[0] ? tabla.porOmision[1] : "asc");
    const nombre = bd(c.req.param("tabla"));
    const ordenar = bd`order by ${bd(`t.${tabla.orden[orden]!}`)} ${dir === "asc" ? bd`asc` : bd`desc`} nulls last, t.id`;

    const [filas, cuenta] = await Promise.all([
      // Primero la página y después el contacto de cada fila: unir antes
      // obligaría a recorrer la tabla entera de contactos.
      bd`
        select ${tabla.campos(bd)}
        from (select t.* from ${nombre} t where ${donde} ${ordenar} limit ${q.porPagina} offset ${(q.pagina - 1) * q.porPagina}) t
        ${tabla.conContacto ? bd`left join contactos c on c.id = t.contacto_id` : bd``} ${ordenar}`,
      bd<{ n: number }[]>`select count(*)::int as n from ${nombre} t where ${donde}`,
    ]);
    return c.json({ total: cuenta[0]!.n, pagina: q.pagina, porPagina: q.porPagina, orden, dir, filas });
  });

  return app;
}

async function leerOpciones(bd: Bd) {
  const valores = async (tabla: string, columna: string) =>
    (await bd<{ v: string }[]>`
      select ${bd(columna)} as v from ${bd(tabla)} where ${bd(columna)} is not null and not ausente group by 1 order by count(*) desc, 1 limit 300`
    ).map((f) => f.v);
  const deLista = async (tabla: string) =>
    (await bd<{ v: string }[]>`
      select v from ${bd(tabla)}, unnest(categorias) v where not ausente group by v order by count(*) desc, v limit 300`
    ).map((f) => f.v);
  const [esfera, ejecutivo, faseContacto, categoriaContacto, perfil, faseCotizacion, categoriaCotizacion, canal, estatusPedido, categoriaPedido] =
    await Promise.all([
      bd<{ v: string }[]>`select distinct esfera as v from ejecutivos where esfera is not null order by 1`.then((f) => f.map((x) => x.v)),
      bd<{ v: string }[]>`select distinct nombre as v from ejecutivos where nombre is not null order by 1`.then((f) => f.map((x) => x.v)),
      valores("contactos", "fase"), valores("contactos", "categoria"), valores("contactos", "perfil"),
      valores("cotizaciones", "fase"), deLista("cotizaciones"), valores("seguimientos", "canal"),
      valores("pedidos", "estatus"), deLista("pedidos"),
    ]);
  return {
    contactos: { esfera, ejecutivo, fase: faseContacto, categoria: categoriaContacto, perfil },
    cotizaciones: { esfera, ejecutivo, fase: faseCotizacion, categoria: categoriaCotizacion },
    seguimientos: { esfera, ejecutivo, canal },
    pedidos: { esfera, ejecutivo, estatus: estatusPedido, categoria: categoriaPedido },
    ejecutivos: { esfera },
  };
}
