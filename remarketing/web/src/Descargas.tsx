import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, type Cobertura, type Conexion, type Descarga, ErrorApi, type EstadoDescarga, viva } from "./api";
import { Enlace } from "./App";
import { diaCalendario, duracion, fecha, fechaHora, numero, sumarDias, titulo } from "./formato";
import { Mapa } from "./Mapa";

const PRIMER_DIA = "2019-01-01";
// Antes de esta fecha Limenka no tiene seguimientos registrados.
const PRIMER_SEGUIMIENTO = "2022-10-01";

const ESTADO: Record<EstadoDescarga, [texto: string, tono: string]> = {
  pendiente: ["En espera", "activo"], en_curso: ["Descargando", "activo"], terminada: ["Completa", "bien"],
  con_fallas: ["Incompleta", "ojo"], fallida: ["Se detuvo", "mal"], cancelada: ["Cancelada", "neutro"],
};

const mensajeDe = (e: unknown) => (e instanceof ErrorApi ? e.message : "Algo salió mal. Inténtalo de nuevo.");

export function Descargas() {
  const [conexion, setConexion] = useState<Conexion>();
  const [lista, setLista] = useState<{ hoy: string; descargas: Descarga[] }>();
  const [cobertura, setCobertura] = useState<Cobertura>();
  const [error, setError] = useState("");

  const actual = lista?.descargas[0];
  const enCurso = viva(actual);

  const refrescar = useCallback(async () => {
    try {
      setLista(await api("/descargas"));
      setError("");
    } catch (e) {
      setError(mensajeDe(e));
    }
  }, []);

  useEffect(() => {
    api<Conexion>("/conexion").then(setConexion, (e) => setError(mensajeDe(e)));
  }, [actual?.id, actual?.estado]);

  // Sigue de cerca una descarga viva; en reposo solo echa un vistazo.
  useEffect(() => {
    let vigente = true;
    let reloj: ReturnType<typeof setTimeout>;
    const vuelta = async () => {
      if (!document.hidden) await refrescar();
      if (vigente) reloj = setTimeout(() => void vuelta(), enCurso ? 2000 : 30_000);
    };
    void vuelta();
    return () => {
      vigente = false;
      clearTimeout(reloj);
    };
  }, [enCurso, refrescar]);

  useEffect(() => {
    let vigente = true;
    const leer = () => {
      if (!document.hidden) api<Cobertura>("/descargas/cobertura").then((c) => vigente && setCobertura(c), () => {});
    };
    leer();
    // Al terminar, el servidor aún puede tener la cuenta de hace unos segundos.
    const reloj = enCurso ? setInterval(leer, 9000) : setTimeout(leer, 9000);
    return () => {
      vigente = false;
      clearInterval(reloj);
    };
  }, [enCurso, actual?.id]);

  if (!conexion || !lista) return error ? <p className="aviso error" role="alert">{error}</p> : <p className="cargando">Cargando…</p>;

  const ultimaBuena = lista.descargas.find((d) => d.estado === "terminada");
  const vacio = cobertura !== undefined && cobertura.totales.contactos === 0;

  return (
    <div className="descarga">
      <div className="principal-col">
        {error && <p className="aviso error" role="alert">{error}</p>}
        <section aria-labelledby="t-datos">
          <div className="encabezado">
            <h1 id="t-datos">Datos de Limenka</h1>
            <p className="suave">{ultimaBuena ? `Última descarga completa: ${fechaHora(ultimaBuena.terminado_en)}` : "Todavía no hay una descarga completa"}</p>
          </div>
          <dl className="totales">
            {(["contactos", "cotizaciones", "seguimientos", "pedidos"] as const).map((k) => (
              <div key={k}>
                <dt>{titulo(k)}</dt>
                <dd>{cobertura ? <Enlace a={`/datos/${k}`}>{numero(cobertura.totales[k])}</Enlace> : "…"}</dd>
              </div>
            ))}
          </dl>
          {actual && (enCurso || ["con_fallas", "fallida", "cancelada"].includes(actual.estado)) && <Avance d={actual} alCambiar={refrescar} />}
          {cobertura && (!vacio || enCurso) && <Mapa cobertura={cobertura} hoy={lista.hoy} enCurso={enCurso} />}
          {vacio && !enCurso && (
            <p className="vacio">{conexion.conectada ? "Aún no hay datos. Elige el periodo en Nueva descarga." : "Para empezar, guarda el token de Limenka."}</p>
          )}
        </section>
        {lista.descargas.length > 0 && <Historial descargas={lista.descargas} />}
      </div>
      <aside className="lateral">
        <Acceso conexion={conexion} alGuardar={setConexion} />
        {conexion.conectada && (
          <>
            <Nueva hoy={lista.hoy} primera={!ultimaBuena} bloqueada={enCurso} alCrear={refrescar} />
            <Automatica conexion={conexion} alGuardar={setConexion} />
          </>
        )}
      </aside>
    </div>
  );
}

function Avance({ d, alCambiar }: { d: Descarga; alCambiar: () => Promise<void> }) {
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState("");
  const inicio = useRef<{ id: number; t: number; hechos: number }>(undefined);
  const activa = viva(d);
  const hechos = d.listos + d.fallidos;

  // El tiempo restante se calcula con el ritmo visto desde que se abrió la
  // pantalla, porque una descarga reanudada no avanzó de corrido.
  if (inicio.current?.id !== d.id) inicio.current = { id: d.id, t: Date.now(), hechos };
  const vistos = hechos - inicio.current.hechos;
  const restante = activa && vistos >= 4 ? ((Date.now() - inicio.current.t) / vistos) * (d.tramos - hechos) : null;

  async function mandar(accion: "cancelar" | "reintentar") {
    setEnviando(true);
    setError("");
    try {
      await api(`/descargas/${d.id}/${accion}`, { metodo: "POST" });
      await alCambiar();
    } catch (e) {
      setError(mensajeDe(e));
    } finally {
      setEnviando(false);
    }
  }

  const tono = ESTADO[d.estado][1];
  return (
    <div className={`avance ${tono}`}>
      <div className="avance-texto">
        <strong>{d.cancelar && activa ? "Cancelando" : ESTADO[d.estado][0]}</strong>
        <span>
          {hechos} de {d.tramos} periodos
          {restante !== null && !d.cancelar && `, faltan ${duracion(restante)}`}
        </span>
        {activa ? (
          <button className="boton" disabled={enviando || d.cancelar} onClick={() => void mandar("cancelar")}>Cancelar</button>
        ) : (
          <button className="boton" disabled={enviando} onClick={() => void mandar("reintentar")}>Reanudar lo que falta</button>
        )}
      </div>
      <progress max={d.tramos || 1} value={hechos} aria-label="Avance de la descarga" />
      <p className="suave">
        {numero(d.contactos)} contactos, {numero(d.cotizaciones)} cotizaciones, {numero(d.seguimientos)} seguimientos y {numero(d.pedidos)} pedidos leídos
      </p>
      {(error || d.error) && <p className="avance-error" role="alert">{error || d.error}</p>}
    </div>
  );
}

function Acceso({ conexion, alGuardar }: { conexion: Conexion; alGuardar: (c: Conexion) => void }) {
  const [abierto, setAbierto] = useState(!conexion.conectada);
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState("");
  const dias = conexion.vence_en ? Math.floor((Date.parse(conexion.vence_en) - Date.now()) / 86_400_000) : null;

  async function guardar(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formulario = e.currentTarget;
    setEnviando(true);
    setError("");
    try {
      alGuardar(await api<Conexion>("/conexion/token", { metodo: "PUT", cuerpo: { token: new FormData(formulario).get("token") } }));
      formulario.reset();
      setAbierto(false);
    } catch (err) {
      setError(mensajeDe(err));
    } finally {
      setEnviando(false);
    }
  }

  return (
    <section aria-labelledby="t-acceso">
      <h2 id="t-acceso">Acceso a Limenka</h2>
      {conexion.conectada && (
        <>
          {conexion.problema && <p className="aviso error" role="alert">{conexion.problema}</p>}
          <p>
            {titulo(conexion.usuario)}
            {conexion.vence_en && dias !== null && (
              <span className={dias < 30 ? "ojo" : "suave"}>{dias < 0 ? " · el token venció el " : " · el token vence el "}{fecha(conexion.vence_en)}</span>
            )}
          </p>
          <details>
            <summary>{conexion.esferas.length === 1 ? "Ve 1 esfera" : `Ve ${conexion.esferas.length} esferas`}</summary>
            <ul className="esferas">{conexion.esferas.map((e) => <li key={e}>{titulo(e)}</li>)}</ul>
          </details>
        </>
      )}
      {abierto ? (
        <form onSubmit={(e) => void guardar(e)}>
          <label className="campo">
            <span>Token</span>
            <input name="token" type="password" autoComplete="off" spellCheck={false} required aria-describedby="ayuda-token" />
          </label>
          <p className="suave" id="ayuda-token">Se prueba con Limenka y se guarda cifrado. No se vuelve a mostrar.</p>
          {error && <p className="aviso error" role="alert">{error}</p>}
          <div className="acciones">
            <button className="boton principal" disabled={enviando}>{enviando ? "Probando…" : "Guardar token"}</button>
            {conexion.conectada && <button type="button" className="boton callado" onClick={() => setAbierto(false)}>Cancelar</button>}
          </div>
        </form>
      ) : (
        <button className="boton" onClick={() => setAbierto(true)}>Cambiar token</button>
      )}
    </section>
  );
}

function Nueva({ hoy, primera, bloqueada, alCrear }: { hoy: string; primera: boolean; bloqueada: boolean; alCrear: () => Promise<void> }) {
  const planes = {
    primera: { desde: PRIMER_DIA, hasta: hoy, notas: sumarDias(hoy, -90) },
    reciente: { desde: sumarDias(hoy, -30), hasta: hoy, notas: sumarDias(hoy, -30) },
    historial: { desde: PRIMER_DIA, hasta: hoy, notas: PRIMER_SEGUIMIENTO },
  };
  const [plan, setPlan] = useState<{ desde: string; hasta: string; notas: string }>(primera ? planes.primera : planes.reciente);
  const [conNotas, setConNotas] = useState(true);
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState("");
  const elegido = (p: typeof plan) => conNotas && p.desde === plan.desde && p.hasta === plan.hasta && p.notas === plan.notas;

  async function descargar(e: FormEvent) {
    e.preventDefault();
    setEnviando(true);
    setError("");
    try {
      await api("/descargas", { metodo: "POST", cuerpo: { desde: plan.desde, hasta: plan.hasta, notasDesde: conNotas ? plan.notas : null } });
      await alCrear();
    } catch (err) {
      setError(mensajeDe(err));
    } finally {
      setEnviando(false);
    }
  }

  return (
    <section aria-labelledby="t-nueva">
      <h2 id="t-nueva">Nueva descarga</h2>
      <form onSubmit={(e) => void descargar(e)}>
        <div className="planes" role="group" aria-label="Periodos frecuentes">
          {([["reciente", "Últimos 30 días"], ["primera", "Todo, seguimientos de 90 días"], ["historial", "Todo, seguimientos desde 2022"]] as const).map(([k, texto]) => (
            <button key={k} type="button" className="plan" aria-pressed={elegido(planes[k])} onClick={() => { setPlan(planes[k]); setConNotas(true); }}>{texto}</button>
          ))}
        </div>
        <div className="par">
          <label className="campo"><span>Desde</span>
            <input type="date" required value={plan.desde} max={plan.hasta} onChange={(e) => setPlan({ ...plan, desde: e.target.value })} />
          </label>
          <label className="campo"><span>Hasta</span>
            <input type="date" required value={plan.hasta} max={hoy} onChange={(e) => setPlan({ ...plan, hasta: e.target.value })} />
          </label>
        </div>
        <label className="casilla">
          <input type="checkbox" checked={conNotas} onChange={(e) => setConNotas(e.target.checked)} />
          <span>Incluir seguimientos</span>
        </label>
        {conNotas && (
          <label className="campo"><span>Seguimientos desde</span>
            <input type="date" required value={plan.notas} max={plan.hasta} onChange={(e) => setPlan({ ...plan, notas: e.target.value })} aria-describedby="ayuda-notas" />
          </label>
        )}
        {conNotas && <p className="suave" id="ayuda-notas">Son lo más pesado: unas 60 consultas a Limenka por cada mes reciente.</p>}
        {error && <p className="aviso error" role="alert">{error}</p>}
        <button className="boton principal" disabled={bloqueada || enviando}>{bloqueada ? "Hay una descarga en curso" : enviando ? "Iniciando…" : "Descargar"}</button>
      </form>
    </section>
  );
}

function Automatica({ conexion, alGuardar }: { conexion: Conexion; alGuardar: (c: Conexion) => void }) {
  const [v, setV] = useState({ activa: conexion.auto_activa, hora: conexion.auto_hora, desde: conexion.auto_desde, diasNotas: conexion.auto_dias_notas });
  const [estado, setEstado] = useState<"" | "guardando" | "guardado">("");
  const [error, setError] = useState("");
  const cambiar = (c: Partial<typeof v>) => { setV({ ...v, ...c }); setEstado(""); };
  const igual = v.activa === conexion.auto_activa && v.hora === conexion.auto_hora && v.desde === conexion.auto_desde && v.diasNotas === conexion.auto_dias_notas;

  async function guardar(e: FormEvent) {
    e.preventDefault();
    setEstado("guardando");
    setError("");
    try {
      alGuardar(await api<Conexion>("/conexion/automatica", { metodo: "PUT", cuerpo: v }));
      setEstado("guardado");
    } catch (err) {
      setError(mensajeDe(err));
      setEstado("");
    }
  }

  return (
    <section aria-labelledby="t-auto">
      <h2 id="t-auto">Descarga diaria</h2>
      <form onSubmit={(e) => void guardar(e)}>
        <label className="casilla">
          <input type="checkbox" checked={v.activa} onChange={(e) => cambiar({ activa: e.target.checked })} />
          <span>Actualizar todos los días</span>
        </label>
        {v.activa && (
          <>
            <div className="par">
              <label className="campo"><span>Hora (CDMX)</span>
                <select value={v.hora} onChange={(e) => cambiar({ hora: Number(e.target.value) })}>
                  {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, "0")}:00</option>)}
                </select>
              </label>
              <label className="campo"><span>Días de seguimientos</span>
                <input type="number" min={1} max={730} required value={v.diasNotas || ""} onChange={(e) => cambiar({ diasNotas: Number(e.target.value) })} />
              </label>
            </div>
            <label className="campo"><span>Contactos, cotizaciones y pedidos desde</span>
              <input type="date" required value={v.desde} onChange={(e) => cambiar({ desde: e.target.value })} aria-describedby="ayuda-auto" />
            </label>
            <p className="suave" id="ayuda-auto">Se vuelve a leer todo el periodo porque Limenka no avisa qué registros viejos cambiaron.</p>
          </>
        )}
        {error && <p className="aviso error" role="alert">{error}</p>}
        <div className="acciones">
          <button className="boton" disabled={igual || estado === "guardando"}>{estado === "guardando" ? "Guardando…" : "Guardar"}</button>
          <span className="suave" role="status">{estado === "guardado" && igual ? "Guardado" : ""}</span>
        </div>
      </form>
    </section>
  );
}

function Historial({ descargas }: { descargas: Descarga[] }) {
  return (
    <section aria-labelledby="t-historial">
      <h2 id="t-historial">Descargas anteriores</h2>
      <div className="rollo">
        <table className="tabla">
          <thead>
            <tr><th>Inicio</th><th>Periodo</th><th>Seguimientos desde</th><th>Resultado</th><th className="num">Registros</th><th className="num">Ya no vienen</th><th className="num">Duración</th></tr>
          </thead>
          <tbody>
            {descargas.map((d) => (
              <tr key={d.id}>
                <td className="fija">{fechaHora(d.iniciado_en ?? d.creado_en)}{d.origen === "automatica" && <span className="suave"> · diaria</span>}</td>
                <td>{diaCalendario(d.desde)} a {diaCalendario(d.hasta)}</td>
                <td>{d.notas_desde ? diaCalendario(d.notas_desde) : "Sin seguimientos"}</td>
                <td><span className={`estado ${ESTADO[d.estado][1]}`}>{ESTADO[d.estado][0]}</span></td>
                <td className="num">{numero(d.contactos + d.cotizaciones + d.seguimientos + d.pedidos)}</td>
                <td className="num">{d.ausentes === null ? "—" : numero(d.ausentes)}</td>
                <td className="num">{d.iniciado_en && d.terminado_en ? duracion(Date.parse(d.terminado_en) - Date.parse(d.iniciado_en)) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
