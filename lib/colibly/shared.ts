// Constantes y helpers sin dependencias de servidor: los usa tanto la UI
// (configuracion/colibly) como el worker. No importar nada de Prisma/fs aquí.

export const COLIBLY_LABELS = [
  { value: "oportunidad", label: "Oportunidad" },
  { value: "prioridad_alta", label: "Prioridad alta" },
  { value: "interesado", label: "Interesado" },
] as const;

export const LABEL_TEXT: Record<string, string> = {
  descartado: "Descartado",
  frio: "Frío",
  interesado: "Interesado",
  oportunidad: "Oportunidad",
  prioridad_alta: "Prioridad alta",
};

// De dónde sale el valor de cada variable de la plantilla de Colibly.
export const VALUE_SOURCES = [
  { value: "lead_name", label: "Nombre del lead" },
  { value: "first_name", label: "Primer nombre del lead" },
  { value: "phone", label: "Teléfono del lead" },
  { value: "lead_id", label: "ID de lead (ej. LM-482913776521)" },
  { value: "label", label: "Calificación (Oportunidad / Prioridad alta)" },
  { value: "score", label: "Puntaje (0-100)" },
  { value: "summary", label: "Resumen del calificador" },
  { value: "producto_interes", label: "Producto de interés" },
  { value: "necesidad_principal", label: "Necesidad principal" },
  { value: "proximos_pasos", label: "Próximos pasos" },
  { value: "urgencia", label: "Urgencia" },
  { value: "presupuesto", label: "Presupuesto" },
  { value: "account_name", label: "Cuenta de WhatsApp en WAB" },
  { value: "public_link", label: "Link público del chat" },
  { value: "fixed", label: "Texto fijo" },
] as const;

export type ValueSource = (typeof VALUE_SOURCES)[number]["value"];

export interface TemplateValueMapping {
  source: ValueSource;
  /** Texto para `fixed`; para las demás fuentes, el respaldo si el dato viene vacío. */
  text?: string;
}

export type TemplateValues = Record<string, TemplateValueMapping>;

export const RECIPIENT_MODES = [
  { value: "lead", label: "Al lead (desde el número de Colibly)" },
  { value: "fixed", label: "A un número fijo (aviso interno al vendedor)" },
] as const;

/**
 * Teléfono en el formato que Colibly espera (+52…). Los wa_id de México a
 * veces llegan con el "1" de celular viejo (521 + 10 dígitos): Colibly guarda
 * un contacto por teléfono, así que hay que normalizar o se duplicaría.
 */
export function toColiblyPhone(raw: string): string {
  const digits = raw.split("@")[0].replace(/\D/g, "");
  if (digits.length === 10) return `+52${digits}`;
  if (digits.length === 13 && digits.startsWith("521")) return `+52${digits.slice(3)}`;
  return `+${digits}`;
}

/** Meta rechaza parámetros con saltos de línea, tabs o más de 4 espacios seguidos. */
export function sanitizeTemplateParam(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ {4,}/g, "   ")
    .trim()
    .slice(0, 1000);
}
