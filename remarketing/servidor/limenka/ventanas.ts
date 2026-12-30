import { finDeMes, sumarDias } from "../tiempo.js";

export interface Ventana {
  desde: string;
  hasta: string;
  conNotas: boolean;
}

// Los seguimientos ("notas") son la sección pesada: unos 30,000 al mes. Donde
// se piden, el periodo se corta en tramos de 3 días; donde no, por mes.
const DIAS_CON_NOTAS = 3;

/** Parte [desde, hasta] en tramos contiguos, del más reciente al más antiguo. */
export function planear(desde: string, hasta: string, notasDesde: string | null): Ventana[] {
  if (desde > hasta) throw new Error("La fecha inicial es posterior a la final.");
  const tramos: Ventana[] = [];
  const corte = notasDesde === null ? null : notasDesde < desde ? desde : notasDesde;
  for (let d = desde; d <= hasta; ) {
    const conNotas = corte !== null && d >= corte;
    let fin = conNotas ? sumarDias(d, DIAS_CON_NOTAS - 1) : finDeMes(d);
    if (!conNotas && corte !== null && fin >= corte) fin = sumarDias(corte, -1);
    if (fin > hasta) fin = hasta;
    tramos.push({ desde: d, hasta: fin, conNotas });
    d = sumarDias(fin, 1);
  }
  return tramos.reverse();
}
