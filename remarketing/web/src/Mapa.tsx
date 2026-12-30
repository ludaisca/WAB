import { type CSSProperties, useState } from "react";
import type { Cobertura } from "./api";
import { compacto, diasDelMes, nombreMes, numero } from "./formato";
import { ir } from "./ruta";

const INICIALES = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];

/**
 * Qué hay descargado, mes por mes. El tono es la cantidad de contactos y la
 * línea inferior, cuántos días del mes tienen sus seguimientos completos: sin
 * ellos no se puede saber si a alguien se le contactó.
 */
export function Mapa({ cobertura, hoy, enCurso }: { cobertura: Cobertura; hoy: string; enCurso: boolean }) {
  const { meses } = cobertura;
  const claves = Object.keys(meses);
  const [visto, setVisto] = useState<string>();
  const primero = Number((claves[0] ?? hoy).slice(0, 4));
  const ultimo = Number(hoy.slice(0, 4));
  const anios = Array.from({ length: ultimo - primero + 1 }, (_, i) => ultimo - i);
  // El tope del tono es el percentil 95: una importación masiva en un solo mes
  // no debe dejar a todos los demás del mismo color.
  const cuentas = Object.values(meses).map((m) => m.contactos ?? 0).sort((a, b) => a - b);
  const tope = Math.max(1, cuentas[Math.floor((cuentas.length - 1) * 0.95)] ?? 1);
  const mostrado = visto ?? hoy.slice(0, 7);
  const m = meses[mostrado] ?? {};

  return (
    <div className="mapa" onMouseLeave={() => setVisto(undefined)}>
      <div className="mapa-rejilla">
        <span />
        {INICIALES.map((i) => <span key={i} className="mapa-mes" aria-hidden>{i}</span>)}
        {anios.map((anio) => [
          <span key={anio} className="mapa-anio">{anio}</span>,
          ...INICIALES.map((_, i) => {
            const clave = `${anio}-${String(i + 1).padStart(2, "0")}`;
            if (clave > hoy.slice(0, 7)) return <span key={clave} />;
            const x = meses[clave] ?? {};
            const n = x.contactos ?? 0;
            const marca = x.fallidos ? "falla" : enCurso && x.pendientes ? "falta" : "";
            return (
              <button
                key={clave}
                className={`celda ${marca}`}
                style={{ "--fuerza": n ? 0.1 + 0.9 * Math.min(1, n / tope) : 0, "--dias": (x.diasNotas ?? 0) / diasDelMes(clave) } as CSSProperties}
                aria-label={`${nombreMes(clave)}: ${numero(n)} contactos${marca === "falla" ? ", no se pudo descargar" : marca === "falta" ? ", por descargar" : ""}`}
                onMouseEnter={() => setVisto(clave)}
                onFocus={() => setVisto(clave)}
                onClick={() => ir(`/datos/contactos?desde=${clave}-01&hasta=${clave}-${diasDelMes(clave)}`)}
              >
                {n ? compacto(n) : ""}
              </button>
            );
          }),
        ])}
      </div>
      <div className="mapa-pie">
        <p>
          <strong>{nombreMes(mostrado)}</strong>: {numero(m.contactos ?? 0)} contactos, {numero(m.cotizaciones ?? 0)} cotizaciones, {numero(m.pedidos ?? 0)} pedidos.{" "}
          {m.diasNotas ? `Seguimientos de ${Math.min(m.diasNotas, diasDelMes(mostrado))} de ${diasDelMes(mostrado)} días.` : "Sin seguimientos."}
        </p>
        <ul className="leyenda">
          <li><i className="muestra tono" />Contactos</li>
          <li><i className="muestra linea" />Días con seguimientos</li>
          {enCurso && <li><i className="muestra falta" />Por descargar</li>}
          {Object.values(meses).some((x) => x.fallidos) && <li><i className="muestra falla" />Con fallas</li>}
        </ul>
      </div>
    </div>
  );
}
