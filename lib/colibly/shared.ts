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
  { value: "lead_id", label: "ID de lead de WAB (ej. LM-482913776521)" },
  { value: "label", label: "Calificación (Oportunidad / Prioridad alta)" },
  { value: "score", label: "Puntaje (0-100)" },
  { value: "summary", label: "Resumen del calificador" },
  { value: "producto_interes", label: "Producto de interés" },
  { value: "necesidad_principal", label: "Necesidad principal" },
  { value: "proximos_pasos", label: "Próximos pasos" },
  { value: "urgencia", label: "Urgencia" },
  { value: "presupuesto", label: "Presupuesto" },
  { value: "account_name", label: "Cuenta de WhatsApp en WAB" },
  { value: "campaign", label: "Campaña de origen" },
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
  "ID de lead: {lead_id}",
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

// ── Reparto por reglas ──────────────────────────────────────────────────────

export const MAX_ROUTES = 20;

export type FallbackMode = "send" | "skip";
export const MAX_ROUTE_WORDS = 30;

export interface RouteRule {
  id: string;
  name: string;
  /** Palabras (o inicio de palabra) a buscar en el nombre de la campaña. */
  words: string[];
  /** Solo cuenta la primera palabra del nombre ("oport_gral_x" → "oport"). */
  firstWordOnly?: boolean;
  /** Cuentas de WhatsApp cuyos leads van a esta regla. */
  accountIds: string[];
}

/** Minúsculas y sin acentos: "Campaña" y "campana" son la misma palabra. */
export function normalizeWord(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

/** Palabras del nombre de la campaña: "oport_gral_sonomax7" → ["oport", "gral", "sonomax7"]. */
export function campaignTokens(name: string | null | undefined): string[] {
  return normalizeWord(name ?? "").split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Regla que le toca a un lead. Primero por nombre de campaña: una palabra de
 * la regla coincide si alguna palabra del nombre empieza con ella ("oport"
 * coincide con "oportunidad"), y gana la regla cuya palabra aparece primero
 * en el nombre — en "oport_gral_…" manda "oport". Empate en la misma palabra:
 * la regla de más arriba. Si ninguna palabra coincide, la primera regla que
 * tenga la cuenta del lead. null = ninguna (va a "todo lo demás").
 */
export function matchRoute<R extends RouteRule>(
  routes: R[],
  lead: { campaignName: string | null | undefined; accountId: string },
): R | null {
  const tokens = campaignTokens(lead.campaignName);
  let best: R | null = null;
  let bestPos = Infinity;
  for (const route of routes) {
    const words = route.words.flatMap(campaignTokens);
    if (words.length === 0) continue;
    const pos = (route.firstWordOnly ? tokens.slice(0, 1) : tokens).findIndex((t) => words.some((w) => t.startsWith(w)));
    if (pos !== -1 && pos < bestPos) {
      best = route;
      bestPos = pos;
    }
  }
  return best ?? routes.find((r) => r.accountIds.includes(lead.accountId)) ?? null;
}

/** "oport, clientes  VET" → ["oport", "clientes", "vet"]. Solo letras y números, como las palabras del nombre. */
export function parseRouteWords(raw: string): string[] {
  return [...new Set(campaignTokens(raw))].slice(0, MAX_ROUTE_WORDS);
}
