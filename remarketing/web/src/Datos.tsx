import { type ReactNode, useEffect, useRef, useState } from "react";
import { api, ErrorApi } from "./api";
import { Enlace } from "./App";
import { Ficha } from "./Ficha";
import { fecha, fechaHora, frase, numero, telefono, titulo } from "./formato";
import { ir, useRuta } from "./ruta";

export interface Producto { sku: string | null; producto: string | null; cantidad: number | null }
interface Fila {
  id: string; nombre?: string; contacto_id?: string; contacto?: string | null; telefono?: string | null; es_cliente?: boolean; es_oportunidad?: boolean;
  fase?: string | null; categoria?: string | null; categorias?: string[]; perfil?: string | null; esfera?: string | null; ejecutivo?: string | null;
  creado_en?: string | null; aprobado_en?: string | null; fecha?: string | null; folio?: string | null; productos?: Producto[]; cerrada?: boolean;
  descartada?: boolean; canal?: string | null; motivo?: string | null; observaciones?: string | null; estatus?: string | null; estatus_salida?: string | null;
  es_demo?: boolean; rol?: string | null; activo?: boolean;
}
interface Respuesta { total: number; pagina: number; porPagina: number; orden: string; dir: "asc" | "desc"; filas: Fila[] }

interface Columna { titulo: string; orden?: string; ver: (f: Fila) => ReactNode; clase?: string }
type Filtro = { clave: string; titulo: string; valores?: [string, string][]; mostrar?: (v: string) => string };
interface Vista { titulo: string; buscar: string; fecha?: string; filtros: Filtro[]; columnas: Columna[]; vacio: string }

const lista = (v: string[] | undefined) => (v?.length ? v.map(frase).join(", ") : "—");
const contacto = (f: Fila) => f.contacto ? titulo(f.contacto) : <span className="suave" title="El contacto no vino en la descarga: se creó antes del periodo o es de una esfera que el token no ve">Sin contacto descargado</span>;
const ESFERA: Filtro = { clave: "esfera", titulo: "Esfera", mostrar: titulo };
const EJECUTIVO: Filtro = { clave: "ejecutivo", titulo: "Ejecutivo", mostrar: titulo };
const FASE: Filtro = { clave: "fase", titulo: "Fase", mostrar: frase };
const CATEGORIA: Filtro = { clave: "categoria", titulo: "Categoría", mostrar: frase };
const colEsfera: Columna = { titulo: "Esfera", orden: "esfera", ver: (f) => titulo(f.esfera) };
const colEjecutivo: Columna = { titulo: "Ejecutivo", orden: "ejecutivo", ver: (f) => titulo(f.ejecutivo) };

export const productosDe = (p: Producto[] | undefined) =>
  (p ?? []).filter((x) => !x.sku?.startsWith("ENVIO")).map((x) => `${(x.cantidad ?? 1) > 1 ? `${x.cantidad} × ` : ""}${x.producto ?? x.sku ?? ""}`).join("; ");

const VISTAS: Record<string, Vista> = {
  contactos: {
    titulo: "Contactos", buscar: "Nombre o teléfono", fecha: "Alta", vacio: "Ningún contacto coincide con estos filtros.",
    filtros: [{ clave: "tipo", titulo: "Tipo", valores: [["lead", "Lead"], ["oportunidad", "Oportunidad"], ["cliente", "Cliente"]] }, FASE, CATEGORIA, ESFERA, EJECUTIVO, { clave: "perfil", titulo: "Perfil", mostrar: frase }],
    columnas: [
      { titulo: "Nombre", orden: "nombre", ver: (f) => titulo(f.nombre), clase: "ancha" },
      { titulo: "Teléfono", ver: (f) => telefono(f.telefono ?? null), clase: "fija" },
      { titulo: "Tipo", ver: (f) => (f.es_cliente ? "Cliente" : f.es_oportunidad ? "Oportunidad" : "Lead") },
      { titulo: "Fase", orden: "fase", ver: (f) => frase(f.fase) },
      { titulo: "Categoría", orden: "categoria", ver: (f) => frase(f.categoria) },
      colEsfera, colEjecutivo,
      { titulo: "Perfil", ver: (f) => frase(f.perfil) },
      { titulo: "Alta", orden: "fecha", ver: (f) => fecha(f.creado_en ?? null), clase: "fija" },
    ],
  },
  cotizaciones: {
    titulo: "Cotizaciones", buscar: "Folio, nombre o teléfono", fecha: "Cotizada", vacio: "Ninguna cotización coincide con estos filtros.",
    filtros: [{ clave: "estatus", titulo: "Estado", valores: [["abierta", "Abierta"], ["cerrada", "Cerrada"], ["descartada", "Descartada"]] }, FASE, CATEGORIA, ESFERA, EJECUTIVO],
    columnas: [
      { titulo: "Folio", orden: "folio", ver: (f) => f.folio ?? "—", clase: "fija" },
      { titulo: "Contacto", ver: contacto },
      { titulo: "Productos", ver: (f) => productosDe(f.productos) || "—", clase: "texto" },
      { titulo: "Fase", orden: "fase", ver: (f) => frase(f.fase) },
      { titulo: "Estado", ver: (f) => (f.descartada ? "Descartada" : f.cerrada ? "Cerrada" : "Abierta") },
      colEsfera, colEjecutivo,
      { titulo: "Cotizada", orden: "fecha", ver: (f) => fecha(f.fecha ?? null), clase: "fija" },
    ],
  },
  seguimientos: {
    titulo: "Seguimientos", buscar: "Nombre o teléfono", fecha: "Fecha", vacio: "Ningún seguimiento coincide con estos filtros.",
    filtros: [{ clave: "canal", titulo: "Canal", mostrar: frase }, ESFERA, EJECUTIVO],
    columnas: [
      { titulo: "Fecha", orden: "fecha", ver: (f) => fechaHora(f.fecha ?? null), clase: "fija" },
      { titulo: "Contacto", ver: contacto },
      { titulo: "Canal", ver: (f) => frase(f.canal) },
      { titulo: "Motivo", ver: (f) => f.motivo ?? "—" },
      { titulo: "Observaciones", ver: (f) => f.observaciones ?? "—", clase: "texto" },
      { titulo: "Ejecutivo", ver: (f) => titulo(f.ejecutivo) },
      { titulo: "Esfera", ver: (f) => titulo(f.esfera) },
    ],
  },
  pedidos: {
    titulo: "Pedidos", buscar: "Folio, nombre o teléfono", fecha: "Creado", vacio: "Ningún pedido coincide con estos filtros.",
    filtros: [{ clave: "estatus", titulo: "Estatus", mostrar: frase }, { clave: "tipo", titulo: "Tipo", valores: [["venta", "Venta"], ["demo", "Demo"]] }, CATEGORIA, ESFERA, EJECUTIVO],
    columnas: [
      { titulo: "Folio", orden: "folio", ver: (f) => f.folio ?? "—", clase: "fija" },
      { titulo: "Contacto", ver: contacto },
      { titulo: "Categorías", ver: (f) => lista(f.categorias), clase: "texto" },
      { titulo: "Tipo", ver: (f) => (f.es_demo ? "Demo" : "Venta") },
      { titulo: "Estatus", orden: "estatus", ver: (f) => frase(f.estatus) },
      { titulo: "Salida", orden: "salida", ver: (f) => frase(f.estatus_salida) },
      colEsfera, colEjecutivo,
      { titulo: "Creado", orden: "fecha", ver: (f) => fecha(f.creado_en ?? null), clase: "fija" },
      { titulo: "Aprobado", orden: "aprobado", ver: (f) => fecha(f.aprobado_en ?? null), clase: "fija" },
    ],
  },
  ejecutivos: {
    titulo: "Ejecutivos", buscar: "Nombre", filtros: [ESFERA], vacio: "Ningún ejecutivo coincide con estos filtros.",
    columnas: [
      { titulo: "Nombre", orden: "nombre", ver: (f) => titulo(f.nombre), clase: "ancha" },
      { titulo: "Rol", orden: "rol", ver: (f) => frase(f.rol) },
      colEsfera,
      { titulo: "Activo", ver: (f) => (f.activo ? "Sí" : "No") },
    ],
  },
};

export function Datos() {
  const { camino, consulta } = useRuta();
  const nombre = camino.split("/")[2] ?? "";
  const tabla = Object.hasOwn(VISTAS, nombre) ? nombre : "contactos";
  const vista = VISTAS[tabla]!;
  const busqueda = consulta.toString();

  const [opciones, setOpciones] = useState<Record<string, Record<string, string[]>>>({});
  const [datos, setDatos] = useState<{ tabla: string; r: Respuesta }>();
  const [error, setError] = useState("");
  const [cargando, setCargando] = useState(true);
  const [abierto, setAbierto] = useState<string>();
  const rollo = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api<typeof opciones>("/datos/opciones").then(setOpciones, () => {});
  }, []);

  useEffect(() => {
    const corte = new AbortController();
    setCargando(true);
    setError("");
    api<Respuesta>(`/datos/${tabla}?${busqueda}`, { senal: corte.signal })
      .then((r) => {
        setDatos({ tabla, r });
        rollo.current?.scrollTo({ top: 0 });
      })
      .catch((e: unknown) => {
        if (!corte.signal.aborted) setError(e instanceof ErrorApi ? e.message : "No se pudo leer la tabla.");
      })
      .finally(() => {
        if (!corte.signal.aborted) setCargando(false);
      });
    return () => corte.abort();
  }, [tabla, busqueda]);

  const poner = (cambios: Record<string, string | null>, reemplazar = false) => {
    const n = new URLSearchParams(busqueda);
    if (!("pagina" in cambios)) n.delete("pagina");
    for (const [k, v] of Object.entries(cambios)) {
      if (v) n.set(k, v);
      else n.delete(k);
    }
    const s = n.toString();
    ir(`/datos/${tabla}${s ? `?${s}` : ""}`, reemplazar);
  };

  const r = datos?.tabla === tabla ? datos.r : undefined;
  const paginas = r ? Math.max(1, Math.ceil(r.total / r.porPagina)) : 1;
  const conFiltros = [...consulta.keys()].some((k) => !["pagina", "orden", "dir"].includes(k));
  const idContacto = (f: Fila) => (tabla === "contactos" ? f.id : tabla === "ejecutivos" || !f.contacto ? undefined : f.contacto_id);

  return (
    <div className="datos">
      <nav className="pestanas" aria-label="Tablas">
        {Object.entries(VISTAS).map(([k, v]) => <Enlace key={k} a={`/datos/${k}`} actual={k === tabla}>{v.titulo}</Enlace>)}
      </nav>

      <div className="filtros" role="search">
        <Buscador key={tabla} valor={consulta.get("texto") ?? ""} pista={vista.buscar} alCambiar={(t) => poner({ texto: t }, true)} />
        {vista.filtros.map((f) => {
          const valores: [string, string][] = f.valores ?? (opciones[tabla]?.[f.clave] ?? []).map((v) => [v, f.mostrar?.(v) ?? v]);
          const valor = consulta.get(f.clave) ?? "";
          return (
            <label key={f.clave} className="campo">
              <span>{f.titulo}</span>
              <select value={valor} onChange={(e) => poner({ [f.clave]: e.target.value })}>
                <option value="">{f.titulo === "Esfera" || f.titulo === "Fase" || f.titulo === "Categoría" ? "Todas" : "Todos"}</option>
                {valor && !valores.some(([v]) => v === valor) && <option value={valor}>{f.mostrar?.(valor) ?? valor}</option>}
                {valores.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
              </select>
            </label>
          );
        })}
        {vista.fecha && (
          <>
            <div className="rango">
              <label className="campo"><span>{vista.fecha} desde</span>
                <input type="date" value={consulta.get("desde") ?? ""} max={consulta.get("hasta") ?? undefined} onChange={(e) => poner({ desde: e.target.value })} />
              </label>
              <label className="campo"><span>Hasta</span>
                <input type="date" value={consulta.get("hasta") ?? ""} min={consulta.get("desde") ?? undefined} onChange={(e) => poner({ hasta: e.target.value })} />
              </label>
            </div>
            <label className="casilla" title="Registros que estaban en Limenka y que la última descarga completa ya no trajo">
              <input type="checkbox" checked={consulta.get("ausentes") === "si"} onChange={(e) => poner({ ausentes: e.target.checked ? "si" : null })} />
              <span>Solo los que ya no vienen</span>
            </label>
          </>
        )}
        {conFiltros && <button className="boton callado" onClick={() => ir(`/datos/${tabla}`)}>Quitar filtros</button>}
      </div>

      {error && <p className="aviso error" role="alert">{error}</p>}
      <div className="rollo alto" ref={rollo} aria-busy={cargando} tabIndex={0} role="region" aria-label={vista.titulo}>
        <table className="tabla">
          <thead>
            <tr>
              {vista.columnas.map((c) => {
                const activa = c.orden !== undefined && r?.orden === c.orden;
                return (
                  <th key={c.titulo} aria-sort={activa ? (r.dir === "asc" ? "ascending" : "descending") : undefined}>
                    {c.orden ? (
                      <button onClick={() => poner({ orden: c.orden!, dir: activa ? (r.dir === "asc" ? "desc" : "asc") : c.orden === "fecha" || c.orden === "aprobado" ? "desc" : "asc" })}>
                        {c.titulo}<span aria-hidden>{activa ? (r.dir === "asc" ? " ↑" : " ↓") : ""}</span>
                      </button>
                    ) : c.titulo}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {r?.filas.map((f) => {
              const id = idContacto(f);
              return (
                <tr key={f.id} className={id ? "abre" : undefined} onClick={id ? () => { if (!getSelection()?.toString()) setAbierto(id); } : undefined}>
                  {vista.columnas.map((c, i) => (
                    <td key={c.titulo} className={c.clase}>
                      {i === 0 && id ? <button className="enlace" onClick={(e) => { e.stopPropagation(); setAbierto(id); }}>{c.ver(f)}</button> : <div>{c.ver(f)}</div>}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
        {r && r.filas.length === 0 && !cargando && (
          <p className="vacio">{conFiltros ? vista.vacio : <>Todavía no hay datos. <Enlace a="/">Haz una descarga</Enlace>.</>}</p>
        )}
        {!r && cargando && <p className="cargando">Cargando…</p>}
      </div>

      {r && r.total > 0 && (
        <div className="paginas">
          <span>{numero(r.total)} {r.total === 1 ? "registro" : "registros"}</span>
          <div>
            <button className="boton" disabled={r.pagina <= 1} onClick={() => poner({ pagina: r.pagina - 1 > 1 ? String(r.pagina - 1) : null })}>Anterior</button>
            <span>Página {numero(r.pagina)} de {numero(paginas)}</span>
            <button className="boton" disabled={r.pagina >= paginas} onClick={() => poner({ pagina: String(r.pagina + 1) })}>Siguiente</button>
          </div>
        </div>
      )}
      {abierto && <Ficha id={abierto} alCerrar={() => setAbierto(undefined)} />}
    </div>
  );
}

function Buscador({ valor, pista, alCambiar }: { valor: string; pista: string; alCambiar: (t: string) => void }) {
  const [texto, setTexto] = useState(valor);
  const enviado = useRef(valor);
  const cambiar = useRef(alCambiar);
  cambiar.current = alCambiar;

  // "Quitar filtros" o el botón Atrás cambian el valor desde afuera.
  useEffect(() => {
    if (valor !== enviado.current) {
      enviado.current = valor;
      setTexto(valor);
    }
  }, [valor]);

  useEffect(() => {
    const limpio = texto.trim();
    if (limpio === enviado.current) return;
    const reloj = setTimeout(() => {
      enviado.current = limpio;
      cambiar.current(limpio);
    }, 350);
    return () => clearTimeout(reloj);
  }, [texto]);

  return (
    <label className="campo buscador">
      <span>Buscar</span>
      <input type="search" value={texto} placeholder={pista} maxLength={100} onChange={(e) => setTexto(e.target.value)} />
    </label>
  );
}
