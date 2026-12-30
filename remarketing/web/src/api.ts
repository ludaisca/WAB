export class ErrorApi extends Error {
  readonly estado: number;
  constructor(estado: number, mensaje: string) {
    super(mensaje);
    this.estado = estado;
  }
}

export const SESION_TERMINADA = "sesion-terminada";

export async function api<T>(ruta: string, opciones: { metodo?: string; cuerpo?: unknown; senal?: AbortSignal } = {}): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api${ruta}`, {
      method: opciones.metodo ?? "GET",
      ...(opciones.cuerpo === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(opciones.cuerpo) }),
      ...(opciones.senal ? { signal: opciones.senal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ErrorApi(0, "No hay conexión con el servidor. Se volverá a intentar.");
  }
  const datos = (await r.json().catch(() => null)) as { error?: string } | null;
  if (!r.ok) {
    if (r.status === 401 && ruta !== "/sesion") window.dispatchEvent(new Event(SESION_TERMINADA));
    throw new ErrorApi(r.status, datos?.error ?? "El servidor no respondió como se esperaba.");
  }
  return datos as T;
}

export interface Conexion {
  conectada: boolean;
  token_guardado_en: string | null;
  usuario: string | null;
  rol: string | null;
  esferas: string[];
  vence_en: string | null;
  problema: string | null;
  auto_activa: boolean;
  auto_hora: number;
  auto_desde: string;
  auto_dias_notas: number;
}

export type EstadoDescarga = "pendiente" | "en_curso" | "terminada" | "con_fallas" | "fallida" | "cancelada";

export interface Descarga {
  id: number;
  origen: "manual" | "automatica";
  estado: EstadoDescarga;
  desde: string;
  hasta: string;
  notas_desde: string | null;
  creado_en: string;
  iniciado_en: string | null;
  terminado_en: string | null;
  cancelar: boolean;
  consultas: number;
  ausentes: number | null;
  error: string | null;
  tramos: number;
  listos: number;
  fallidos: number;
  contactos: number;
  cotizaciones: number;
  seguimientos: number;
  pedidos: number;
}

export interface Mes {
  contactos?: number;
  cotizaciones?: number;
  seguimientos?: number;
  pedidos?: number;
  diasNotas?: number;
  pendientes?: number;
  fallidos?: number;
}

export interface Cobertura {
  totales: { contactos: number; cotizaciones: number; seguimientos: number; pedidos: number };
  meses: Record<string, Mes>;
}

export const viva = (d: Descarga | undefined): boolean => d?.estado === "pendiente" || d?.estado === "en_curso";
