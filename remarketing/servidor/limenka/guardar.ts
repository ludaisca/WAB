import type postgres from "postgres";
import type { Pagina } from "./cliente.js";

type Bd = postgres.ISql<{}>;

export interface Conteo {
  contactos: number;
  cotizaciones: number;
  seguimientos: number;
  pedidos: number;
}

// Un INSERT ... ON CONFLICT no puede tocar dos veces la misma fila.
function sinRepetir<T>(filas: T[], id: (f: T) => string): T[] {
  return [...new Map(filas.map((f) => [id(f), f])).values()];
}

const json = (bd: Bd, filas: unknown[]) => bd.json(filas as postgres.JSONValue);

const responsable = (f: { ejecutivoId: string | null; ejecutivo: string | null; grupoId: string | null; grupo: string | null }) => ({
  ejecutivo_id: f.ejecutivoId, ejecutivo: f.ejecutivo, esfera_id: f.grupoId, esfera: f.grupo,
});

/** Guarda una página. `marca` identifica a la descarga que trajo cada fila. */
export async function guardarPagina(bd: Bd, p: Pagina, conNotas: boolean, marca: Date): Promise<Conteo> {
  const contactos = sinRepetir(p.contactos.datos, (f) => f.id).map((f) => ({
    id: f.id, nombre: f.fullname, telefono: f.phone, telefono_alterno: f.optionalphone, es_cliente: f.isclient,
    es_oportunidad: f.isoportunity, fase_id: f.phaseId, fase: f.fase, categoria_id: f.categoryId, categoria: f.categoria,
    perfil: f.clienttype, linea: f.linea, creado_en: f.createdAt, ...responsable(f),
  }));
  if (contactos.length) {
    await bd`
      insert into contactos (id, nombre, telefono, telefono_alterno, es_cliente, es_oportunidad, fase_id, fase, categoria_id,
        categoria, perfil, linea, creado_en, ejecutivo_id, ejecutivo, esfera_id, esfera, visto_en)
      select x.*, ${marca}::timestamptz from jsonb_to_recordset(${json(bd, contactos)}::jsonb) as x(
        id text, nombre text, telefono text, telefono_alterno text, es_cliente boolean, es_oportunidad boolean, fase_id text,
        fase text, categoria_id text, categoria text, perfil text, linea text, creado_en timestamptz, ejecutivo_id text,
        ejecutivo text, esfera_id text, esfera text)
      on conflict (id) do update set
        nombre = excluded.nombre, telefono = excluded.telefono, telefono_alterno = excluded.telefono_alterno,
        es_cliente = excluded.es_cliente, es_oportunidad = excluded.es_oportunidad, fase_id = excluded.fase_id,
        fase = excluded.fase, categoria_id = excluded.categoria_id, categoria = excluded.categoria, perfil = excluded.perfil,
        linea = excluded.linea, creado_en = excluded.creado_en, ejecutivo_id = excluded.ejecutivo_id,
        ejecutivo = excluded.ejecutivo, esfera_id = excluded.esfera_id, esfera = excluded.esfera,
        visto_en = excluded.visto_en, ausente = false`;
  }

  const cotizaciones = sinRepetir(p.cotizaciones.datos, (f) => f.oportunidad_id).map((f) => ({
    id: f.oportunidad_id, contacto_id: f.prospecto_id, folio: f.folio, fase_id: f.phaseId, fase: f.fase, categorias: f.categorias,
    skus: f.skus, productos: f.productos, fecha: f.fecha_cotizacion, cerrada: f.iscloseout, descartada: f.descartada,
    estado: f.current_status, ...responsable(f),
  }));
  if (cotizaciones.length) {
    await bd`
      insert into cotizaciones (id, contacto_id, folio, fase_id, fase, categorias, skus, productos, fecha, cerrada, descartada,
        estado, ejecutivo_id, ejecutivo, esfera_id, esfera, visto_en)
      select x.*, ${marca}::timestamptz from jsonb_to_recordset(${json(bd, cotizaciones)}::jsonb) as x(
        id text, contacto_id text, folio text, fase_id text, fase text, categorias text[], skus text[], productos jsonb,
        fecha timestamptz, cerrada boolean, descartada boolean, estado text, ejecutivo_id text, ejecutivo text,
        esfera_id text, esfera text)
      on conflict (id) do update set
        contacto_id = excluded.contacto_id, folio = excluded.folio, fase_id = excluded.fase_id, fase = excluded.fase,
        categorias = excluded.categorias, skus = excluded.skus, productos = excluded.productos, fecha = excluded.fecha,
        cerrada = excluded.cerrada, descartada = excluded.descartada, estado = excluded.estado,
        ejecutivo_id = excluded.ejecutivo_id, ejecutivo = excluded.ejecutivo, esfera_id = excluded.esfera_id,
        esfera = excluded.esfera, visto_en = excluded.visto_en, ausente = false`;
  }

  // En los tramos sin notas se deja de paginar antes de agotarlas. Guardar ese
  // pedazo haría creer que el historial está completo, así que se descarta.
  const seguimientos = !conNotas ? [] : sinRepetir(p.seguimientos.datos, (f) => f.id).map((f) => ({
    id: f.id, contacto_id: f.prospectId, cotizacion_id: f.opportunityId, fecha: f.fecha, canal: f.canal, estatus: f.estatus,
    motivo: f.motivo, observaciones: f.observaciones, ...responsable(f),
  }));
  if (seguimientos.length) {
    await bd`
      insert into seguimientos (id, contacto_id, cotizacion_id, fecha, canal, estatus, motivo, observaciones, ejecutivo_id,
        ejecutivo, esfera_id, esfera, visto_en)
      select x.*, ${marca}::timestamptz from jsonb_to_recordset(${json(bd, seguimientos)}::jsonb) as x(
        id text, contacto_id text, cotizacion_id text, fecha timestamptz, canal text, estatus integer, motivo text,
        observaciones text, ejecutivo_id text, ejecutivo text, esfera_id text, esfera text)
      on conflict (id) do update set
        contacto_id = excluded.contacto_id, cotizacion_id = excluded.cotizacion_id, fecha = excluded.fecha,
        canal = excluded.canal, estatus = excluded.estatus, motivo = excluded.motivo, observaciones = excluded.observaciones,
        ejecutivo_id = excluded.ejecutivo_id, ejecutivo = excluded.ejecutivo, esfera_id = excluded.esfera_id,
        esfera = excluded.esfera, visto_en = excluded.visto_en, ausente = false`;
  }

  const pedidos = sinRepetir(p.pedidos.datos, (f) => f.id).map((f) => ({
    id: f.id, folio: f.folio, contacto_id: f.prospectId, cotizacion_id: f.opportunityId, estatus: f.estatus,
    estatus_salida: f.estatus_salida, cancelado: f.canceled, es_demo: f.isdemo, categorias: f.categorias_compradas, skus: f.skus,
    creado_en: f.createdAt, aprobado_en: f.approvedAt, ...responsable(f),
  }));
  if (pedidos.length) {
    await bd`
      insert into pedidos (id, folio, contacto_id, cotizacion_id, estatus, estatus_salida, cancelado, es_demo, categorias, skus,
        creado_en, aprobado_en, ejecutivo_id, ejecutivo, esfera_id, esfera, visto_en)
      select x.*, ${marca}::timestamptz from jsonb_to_recordset(${json(bd, pedidos)}::jsonb) as x(
        id text, folio text, contacto_id text, cotizacion_id text, estatus text, estatus_salida text, cancelado boolean,
        es_demo boolean, categorias text[], skus text[], creado_en timestamptz, aprobado_en timestamptz, ejecutivo_id text,
        ejecutivo text, esfera_id text, esfera text)
      on conflict (id) do update set
        folio = excluded.folio, contacto_id = excluded.contacto_id, cotizacion_id = excluded.cotizacion_id,
        estatus = excluded.estatus, estatus_salida = excluded.estatus_salida, cancelado = excluded.cancelado,
        es_demo = excluded.es_demo, categorias = excluded.categorias, skus = excluded.skus, creado_en = excluded.creado_en,
        aprobado_en = excluded.aprobado_en, ejecutivo_id = excluded.ejecutivo_id, ejecutivo = excluded.ejecutivo,
        esfera_id = excluded.esfera_id, esfera = excluded.esfera, visto_en = excluded.visto_en, ausente = false`;
  }

  return { contactos: contactos.length, cotizaciones: cotizaciones.length, seguimientos: seguimientos.length, pedidos: pedidos.length };
}

export async function guardarEjecutivos(bd: Bd, p: Pagina, marca: Date): Promise<void> {
  const filas = sinRepetir(p.ejecutivos.datos, (f) => f.id).map((f) => ({
    id: f.id, nombre: f.fullname, rol: f.rol, activo: f.isactive, esfera_id: f.grupoId, esfera: f.grupo,
  }));
  if (!filas.length) return;
  await bd`
    insert into ejecutivos (id, nombre, rol, activo, esfera_id, esfera, visto_en)
    select x.*, ${marca}::timestamptz from jsonb_to_recordset(${json(bd, filas)}::jsonb) as x(
      id text, nombre text, rol text, activo boolean, esfera_id text, esfera text)
    on conflict (id) do update set nombre = excluded.nombre, rol = excluded.rol, activo = excluded.activo,
      esfera_id = excluded.esfera_id, esfera = excluded.esfera, visto_en = excluded.visto_en`;
}
