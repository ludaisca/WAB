import { z } from "zod";

// GET /agents/datos-comerciales. Comportamiento confirmado contra el servicio:
//  - desde/hasta son días de la Ciudad de México e incluyen el día final;
//  - `page` avanza las cinco secciones a la vez y cada una avisa con hay_mas;
//  - `limit` acepta de 1 a 500;
//  - cada sección se filtra por su propia fecha.
export const LIMITE = 500;

const texto = z.string().nullish().transform((v) => limpiar(v));
const bandera = z.boolean().nullish().transform((v) => v ?? false);
const lista = z.array(z.string().nullable()).nullish().transform((v) => (v ?? []).filter((x): x is string => !!x).map((x) => x.trim()));
const fecha = z.string().nullish().transform((v) => (v && !Number.isNaN(Date.parse(v)) ? v : null));

// Postgres no admite el carácter nulo en texto ni en jsonb.
function limpiar(v: string | null | undefined): string | null {
  const t = v?.replaceAll("\u0000", "").trim();
  return t ? t : null;
}

const responsable = { ejecutivoId: texto, ejecutivo: texto, grupoId: texto, grupo: texto };

const seccion = <T extends z.ZodType>(fila: T) => z.object({ hay_mas: z.boolean(), datos: z.array(fila) });

const respuesta = z.object({
  usuario: z.object({ nombre: texto, rol: texto }),
  contactos: seccion(
    z.object({
      id: z.string(), fullname: texto, phone: texto, optionalphone: texto, isclient: bandera, isoportunity: bandera,
      phaseId: texto, fase: texto, categoryId: texto, categoria: texto, clienttype: texto, linea: texto, createdAt: fecha,
      ...responsable,
    }),
  ),
  cotizaciones: seccion(
    z.object({
      oportunidad_id: z.string(), prospecto_id: texto, folio: texto, phaseId: texto, fase: texto, categorias: lista, skus: lista,
      productos: z.array(z.object({ sku: texto, producto: texto, categoria: texto, cantidad: z.number().nullish().transform((v) => v ?? null) })).nullish().transform((v) => v ?? []),
      fecha_cotizacion: fecha, iscloseout: bandera, descartada: bandera, current_status: texto,
      ...responsable,
    }),
  ),
  seguimientos: seccion(
    z.object({
      id: z.string(), prospectId: texto, opportunityId: texto, fecha, canal: texto,
      estatus: z.number().int().nullish().transform((v) => v ?? null), motivo: texto, observaciones: texto,
      ...responsable,
    }),
  ),
  pedidos: seccion(
    z.object({
      id: z.string(), folio: texto, prospectId: texto, opportunityId: texto, estatus: texto, estatus_salida: texto,
      canceled: bandera, isdemo: bandera, createdAt: fecha, approvedAt: fecha, categorias_compradas: lista, skus: lista,
      ...responsable,
    }),
  ),
  ejecutivos: seccion(z.object({ id: z.string(), fullname: texto, rol: texto, isactive: bandera, grupoId: texto, grupo: texto })),
});

export type Pagina = z.output<typeof respuesta>;

/** El token ya no sirve: seguir intentando no lo arregla. */
export class TokenRechazado extends Error {}
/** Limenka no respondió bien después de varios intentos. */
export class LimenkaNoDisponible extends Error {}

export interface OpcionesCliente {
  url: string;
  token: string;
  /** Milisegundos base de espera entre reintentos. */
  espera?: number;
  intentos?: number;
  limiteMs?: number;
  alConsultar?: () => void;
}

const dormir = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class ClienteLimenka {
  readonly #o: Required<Omit<OpcionesCliente, "alConsultar">> & Pick<OpcionesCliente, "alConsultar">;

  constructor(opciones: OpcionesCliente) {
    this.#o = { espera: 3000, intentos: 4, limiteMs: 60_000, ...opciones };
  }

  async pagina(p: { desde: string; hasta: string; pagina: number; limite?: number }): Promise<Pagina> {
    const url = new URL("/agents/datos-comerciales", this.#o.url);
    url.search = new URLSearchParams({
      desde: p.desde, hasta: p.hasta, limit: String(p.limite ?? LIMITE), page: String(p.pagina),
    }).toString();

    let ultimo = "";
    for (let intento = 1; intento <= this.#o.intentos; intento++) {
      let pausa = this.#o.espera * intento;
      this.#o.alConsultar?.();
      try {
        const r = await fetch(url, {
          headers: { Authorization: `Bearer ${this.#o.token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(this.#o.limiteMs),
          redirect: "error",
        });
        if (r.status === 401 || r.status === 403) {
          await r.body?.cancel();
          throw new TokenRechazado("Limenka rechazó el token: venció, fue revocado o no tiene permiso.");
        }
        if (r.ok) {
          const leido = respuesta.safeParse(await r.json());
          if (leido.success) return leido.data;
          const falla = leido.error.issues[0];
          throw new LimenkaNoDisponible(`La respuesta de Limenka cambió de forma en "${falla?.path.join(".") ?? "?"}".`);
        }
        const mensaje = await r.text().then(mensajeDe, () => "");
        // Un 400 es un error de la consulta; repetirla daría lo mismo.
        if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) {
          throw new LimenkaNoDisponible(`Limenka respondió ${r.status}${mensaje ? `: ${mensaje}` : ""}`);
        }
        ultimo = `respondió ${r.status}`;
        const pedida = Number(r.headers.get("retry-after"));
        if (pedida > 0) pausa = Math.max(pausa, Math.min(pedida, 120) * 1000);
      } catch (error) {
        if (error instanceof TokenRechazado || error instanceof LimenkaNoDisponible) throw error;
        ultimo = error instanceof Error && error.name === "TimeoutError" ? "tardó demasiado en responder" : "no se pudo conectar";
      }
      if (intento < this.#o.intentos) await dormir(pausa);
    }
    throw new LimenkaNoDisponible(`Limenka ${ultimo} en ${this.#o.intentos} intentos.`);
  }
}

function mensajeDe(cuerpo: string): string {
  try {
    const m = (JSON.parse(cuerpo) as { message?: unknown }).message;
    return typeof m === "string" ? m.slice(0, 300) : "";
  } catch {
    return "";
  }
}

/** Vencimiento declarado en el propio token (sin verificar la firma: solo es informativo). */
export function vencimientoDe(token: string): Date | null {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown };
    return typeof exp === "number" ? new Date(exp * 1000) : null;
  } catch {
    return null;
  }
}
