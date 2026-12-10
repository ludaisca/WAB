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

/** Números con plantillas (api / coexistence): se le puede escribir primero a un teléfono. */
export const RECIPIENT_MODES_TEMPLATE = [
  { value: "lead", label: "Al lead (plantilla desde el número de Colibly)" },
  { value: "fixed", label: "A un número fijo (aviso interno al vendedor)" },
] as const;

/** Números por QR: sin plantillas, solo texto a una conversación que ya exista. */
export const RECIPIENT_MODES_QR = [
  { value: "conversation", label: "A un grupo o chat que ya existe en Colibly" },
  { value: "lead", label: "Al lead, solo si ya tiene conversación con ese número" },
] as const;

export type RecipientMode = "lead" | "fixed" | "conversation";

export const isQrChannel = (kind: string | null | undefined) => kind === "qr";

/** Variables del texto libre (QR): {lead_name}, {summary}, … — todas menos "fixed", más el ejecutivo en turno. */
export const TEXT_VARIABLES: { value: string; label: string }[] = [
  { value: "ejecutivo", label: "Ejecutivo en turno, arrobado (@número)" },
  { value: "ejecutivo_nombre", label: "Nombre del ejecutivo en turno" },
  ...VALUE_SOURCES.filter((s) => s.value !== "fixed"),
];

export interface Executive {
  name: string;
  phone: string;
}

export const MAX_EXECUTIVES = 20;

/** Lista de ejecutivos desde el JSON guardado, descartando entradas inválidas. */
export function parseExecutives(raw: unknown): Executive[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e): e is Executive => !!e && typeof e === "object" && typeof e.phone === "string" && e.phone.length >= 10)
    .map((e) => ({ name: typeof e.name === "string" ? e.name : "", phone: e.phone }));
}

/**
 * Número como lo usa WhatsApp para arrobar en un grupo (sin "+"). Los
 * celulares de México van como 521 + 10 dígitos, igual que llegan los wa_id.
 */
export function mentionNumber(phone: string): string {
  const d = phone.replace(/\D/g, "");
  if (d.length === 10) return `521${d}`;
  if (d.length === 12 && d.startsWith("52")) return `521${d.slice(2)}`;
  return d;
}

export const DEFAULT_MESSAGE_TEXT = [
  "Lead para {ejecutivo}",
  "{label} ({score}/100)",
  "Nombre: {lead_name}",
  "Teléfono: {phone}",
  "Producto: {producto_interes}",
  "Necesidad: {necesidad_principal}",
  "Resumen: {summary}",
  "Próximos pasos: {proximos_pasos}",
  "Chat: {public_link}",
].join("\n");

export const MESSAGE_TEXT_MAX = 4000;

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
