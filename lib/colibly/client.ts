// Cliente mínimo de la API pública de Colibly (https://crm.colibly.com/docs/api).
// Autenticación: `Authorization: Bearer sk_live_…`. Límite: 120 req/min por llave.
// Errores: siempre `{ error: { code, message, details?, requestId } }`.
import { fetchWithTimeout } from "@/lib/http/fetch-with-timeout";

const BASE_URL = (process.env.COLIBLY_API_BASE || "https://crm.colibly.com/api/v1").replace(/\/$/, "");
const TIMEOUT_MS = 15_000;

export class ColiblyError extends Error {
  constructor(
    message: string,
    public status: number | null,
    public code: string | null,
    public details: Record<string, unknown> | null,
  ) {
    super(message);
    this.name = "ColiblyError";
  }

  /** Transitorio: vale la pena reintentar en un tick posterior. */
  get retryable(): boolean {
    if (this.status === null) return true; // red / timeout
    return this.status === 408 || this.status === 429 || this.status >= 500;
  }

  /** La llave dejó de servir: no tiene caso seguir intentando con ella. */
  get isAuthError(): boolean {
    return this.status === 401 || this.code === "insufficient_scope";
  }
}

async function request<T>(
  apiKey: string,
  method: "GET" | "POST" | "PATCH" | "PUT",
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey.slice(0, 255);

  let res: Response;
  try {
    res = await fetchWithTimeout(`${BASE_URL}${path}`, TIMEOUT_MS, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    const msg = err instanceof Error && err.name === "AbortError" ? "Colibly no respondió a tiempo" : "No se pudo conectar con Colibly";
    throw new ColiblyError(msg, null, null, null);
  }

  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const e = (json as { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null)?.error;
    throw new ColiblyError(
      e?.message || `Colibly respondió ${res.status}`,
      res.status,
      e?.code ?? null,
      e?.details ?? null,
    );
  }
  return json as T;
}

// ─── Tipos (solo lo que WAB usa) ──────────────────────────────────────────

export interface ColiblyMe {
  organization: { id: string; name: string };
  key: { id: string; name: string; scopes: string[]; channelIds: string[] | null };
  access: "full" | "read_only" | "suspended";
}

export interface ColiblyChannel {
  id: string;
  name: string;
  phone: string;
  kind: string;
  status: string;
  templates: boolean;
}

export interface ColiblyTemplateField {
  key: string;
  label: string;
  kind: string;
  example?: string | null;
}

export interface ColiblyTemplate {
  id: string;
  name: string;
  language: string;
  category: string;
  channelIds: string[];
  body: string;
  fields: ColiblyTemplateField[];
  sendable: boolean;
}

export interface ColiblyConversation {
  id: string;
  contactId: string | null;
  contact: { id: string; name: string | null; phone: string | null } | null;
  channelId: string;
  status: string;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  canSendText: boolean;
  isGroup: boolean;
}

export interface ColiblyContact {
  id: string;
  phone: string;
  name: string | null;
}

export interface ColiblyMessage {
  id: string;
  status: string;
}

// ─── Endpoints ─────────────────────────────────────────────────────────────

export const colibly = {
  me: (apiKey: string) => request<ColiblyMe>(apiKey, "GET", "/me"),

  channels: async (apiKey: string) =>
    (await request<{ data: ColiblyChannel[] }>(apiKey, "GET", "/channels")).data,

  templates: async (apiKey: string) =>
    (await request<{ data: ColiblyTemplate[] }>(apiKey, "GET", "/templates")).data,

  /** Una página de conversaciones (máx. 100), la de actividad más reciente primero. */
  conversations: (
    apiKey: string,
    query: { channelId?: string; contactId?: string; limit?: number; cursor?: string },
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") qs.set(k, String(v));
    return request<{ data: ColiblyConversation[]; nextCursor: string | null }>(apiKey, "GET", `/conversations?${qs}`);
  },

  conversation: (apiKey: string, id: string) =>
    request<ColiblyConversation>(apiKey, "GET", `/conversations/${encodeURIComponent(id)}`),

  /** Busca un contacto existente por teléfono (solo lectura). */
  findContactByPhone: async (apiKey: string, phone: string) =>
    (await request<{ data: ColiblyContact[] }>(apiKey, "GET", `/contacts?phone=${encodeURIComponent(phone)}&limit=1`)).data[0] ?? null,

  sendTemplate: (
    apiKey: string,
    body: { channelId: string; to: string; template: { name: string; language?: string; values: Record<string, string> } },
    idempotencyKey?: string,
  ) => request<ColiblyMessage>(apiKey, "POST", "/messages", body, idempotencyKey),

  /** Texto libre a una conversación existente (números por QR, o ventana de 24 h abierta). */
  sendText: (apiKey: string, body: { conversationId: string; text: string }, idempotencyKey?: string) =>
    request<ColiblyMessage>(apiKey, "POST", "/messages", body, idempotencyKey),
};

/** Nombre legible de una conversación para los selectores (grupo o chat). */
export function conversationLabel(c: ColiblyConversation): string {
  const name = c.contact?.name?.trim() || c.contact?.phone || "Sin nombre";
  return c.isGroup ? `Grupo · ${name}` : c.contact?.phone && c.contact.name ? `${name} · ${c.contact.phone}` : name;
}
