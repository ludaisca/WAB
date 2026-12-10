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

export interface ColiblyPipeline {
  id: string;
  name: string;
  isDefault: boolean;
  stages: { id: string; name: string; position: number; outcome: string }[];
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

  pipelines: async (apiKey: string) =>
    (await request<{ data: ColiblyPipeline[] }>(apiKey, "GET", "/pipelines")).data,

  createContact: (
    apiKey: string,
    body: { phone: string; name?: string | null; tags?: string[]; stageId?: string | null },
    idempotencyKey?: string,
  ) => request<ColiblyContact>(apiKey, "POST", "/contacts", body, idempotencyKey),

  updateContact: (apiKey: string, id: string, body: { stageId?: string | null; name?: string | null }) =>
    request<ColiblyContact>(apiKey, "PATCH", `/contacts/${encodeURIComponent(id)}`, body),

  addTags: (apiKey: string, id: string, add: string[]) =>
    request<ColiblyContact>(apiKey, "POST", `/contacts/${encodeURIComponent(id)}/tags`, { add, remove: [] }),

  addNote: (apiKey: string, id: string, body: string) =>
    request<{ id: string }>(apiKey, "POST", `/contacts/${encodeURIComponent(id)}/notes`, { body }),

  sendTemplate: (
    apiKey: string,
    body: { channelId: string; to: string; template: { name: string; language?: string; values: Record<string, string> } },
    idempotencyKey?: string,
  ) => request<ColiblyMessage>(apiKey, "POST", "/messages", body, idempotencyKey),
};

/**
 * Crea el contacto o, si ya existe (409 con `details.contactId`), devuelve el
 * existente después de agregarle las etiquetas y, si se pidió, moverlo de etapa.
 * La API no tiene upsert: este es el patrón que su documentación sugiere.
 */
export async function upsertColiblyContact(
  apiKey: string,
  input: { phone: string; name: string | null; tags: string[]; stageId: string | null },
  idempotencyKey: string,
): Promise<string> {
  try {
    const created = await colibly.createContact(
      apiKey,
      {
        phone: input.phone,
        name: input.name,
        tags: input.tags.length ? input.tags : undefined,
        stageId: input.stageId || undefined,
      },
      idempotencyKey,
    );
    return created.id;
  } catch (err) {
    const existingId = err instanceof ColiblyError && err.status === 409 ? err.details?.contactId : null;
    if (typeof existingId !== "string") throw err;
    if (input.tags.length) await colibly.addTags(apiKey, existingId, input.tags);
    if (input.stageId) await colibly.updateContact(apiKey, existingId, { stageId: input.stageId });
    return existingId;
  }
}
