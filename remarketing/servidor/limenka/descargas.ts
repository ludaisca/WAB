import type postgres from "postgres";
import type { Bd } from "../bd.js";
import { planear } from "./ventanas.js";

export class DescargaEnCurso extends Error {
  constructor() {
    super("Ya hay una descarga en curso. Espera a que termine o cancélala.");
  }
}

export interface NuevaDescarga {
  origen: "manual" | "automatica";
  desde: string;
  hasta: string;
  notasDesde: string | null;
  diaProgramado?: string;
}

const esDuplicado = (e: unknown) => (e as { code?: string } | null)?.code === "23505";

export async function crearDescarga(bd: Bd, d: NuevaDescarga): Promise<number> {
  const ventanas = planear(d.desde, d.hasta, d.notasDesde).map((v, orden) => ({ orden, desde: v.desde, hasta: v.hasta, con_notas: v.conNotas }));
  try {
    return await bd.begin(async (tx) => {
      const [fila] = await tx<{ id: number }[]>`
        insert into descargas (origen, desde, hasta, notas_desde, dia_programado)
        values (${d.origen}, ${d.desde}, ${d.hasta}, ${d.notasDesde}, ${d.diaProgramado ?? null})
        returning id`;
      await tx`
        insert into descarga_ventanas (descarga_id, desde, hasta, con_notas)
        select ${fila!.id}::int, x.desde, x.hasta, x.con_notas
        from jsonb_to_recordset(${tx.json(ventanas as postgres.JSONValue)}::jsonb) as x(orden int, desde date, hasta date, con_notas boolean)
        order by x.orden`;
      return fila!.id;
    });
  } catch (error) {
    if (esDuplicado(error)) throw new DescargaEnCurso();
    throw error;
  }
}

/** Vuelve a poner en la fila lo que faltó. Lo ya descargado no se repite. */
export async function reintentarDescarga(bd: Bd, id: number): Promise<boolean> {
  try {
    return await bd.begin(async (tx) => {
      const r = await tx`
        update descargas set estado = 'pendiente', cancelar = false, error = null, terminado_en = null
        where id = ${id} and estado in ('con_fallas', 'fallida', 'cancelada')
          and id = (select max(id) from descargas)`;
      if (r.count === 0) return false;
      await tx`update descarga_ventanas set estado = 'pendiente', error = null where descarga_id = ${id} and estado = 'fallida'`;
      return true;
    });
  } catch (error) {
    if (esDuplicado(error)) throw new DescargaEnCurso();
    throw error;
  }
}

export async function cancelarDescarga(bd: Bd, id: number): Promise<boolean> {
  const r = await bd`update descargas set cancelar = true where id = ${id} and estado in ('pendiente', 'en_curso')`;
  return r.count > 0;
}
