// Envío de leads calificados a Colibly. Lo corre el worker colibly-push
// (tick cada 5 min + "Ejecutar ahora" desde /configuracion/colibly).
//
// Colibly es solo el mensajero: por cada lead se manda un WhatsApp desde un
// número de Colibly — plantilla desde un número con API, o texto desde un
// número por QR a una conversación que ya exista (grupo, chat del vendedor o
// chat previo con el lead). No se crean contactos, etiquetas ni notas allá. Cada paso ya hecho se
// guarda en ColiblyLeadPush, así un reintento retoma donde se quedó y nunca
// repite la nota ni el mensaje (el mensaje además lleva Idempotency-Key).
import { Prisma, type ColiblyIntegration, type ColiblyLeadPush, type ColiblyRoute } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto";
import { getUserAccountIds } from "@/lib/shared-accounts";
import { formatLeadId } from "@/lib/whatsapp/lead-id";
import { isFallbackName } from "@/lib/whatsapp/contact-name";
import { ensurePublicChatToken, publicChatUrl } from "@/lib/whatsapp/chat-public-link";
import { fetchChatAttributions } from "@/lib/whatsapp/chat-attribution";
import { ColiblyError, colibly } from "./client";
import {
  BALANCE_DAYS,
  BALANCE_NAME,
  LABEL_TEXT,
  MESSAGE_TEXT_MAX,
  TEXT_VARIABLES,
  isQrChannel,
  matchRoute,
  detectedTextOf,
  mentionNumber,
  parseExecutives,
  activeExecutives,
  balanceCandidates,
  parseFallbackMode,
  pickBalanced,
  type Executive,
  sanitizeTemplateParam,
  toColiblyPhone,
  type TemplateValues,
} from "./shared";

// Cada lead cuesta 3-5 llamadas; 20 por corrida = ~100 llamadas, lejos del
// límite de 120/min de Colibly aun con el respiro entre leads.
const BATCH_SIZE = 20;
const CANDIDATE_POOL = 100;
const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 10 * 60_000;
const PAUSE_BETWEEN_LEADS_MS = 500;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const LEAD_INCLUDE = {
  scorer: { select: { name: true } },
  chat: {
    select: {
      id: true,
      accountId: true,
      remoteJid: true,
      name: true,
      account: { select: { name: true, leadIdPrefix: true } },
      contact: { select: { name: true, realName: true, leadNumber: true, blockedAt: true } },
    },
  },
} satisfies Prisma.WALeadScoreInclude;

type LeadScoreWithChat = Prisma.WALeadScoreGetPayload<{ include: typeof LEAD_INCLUDE }>;

export interface LeadData {
  leadName: string;
  phone: string;
  leadId: string;
  label: string;
  score: number;
  summary: string;
  scorerName: string;
  accountName: string;
  /** Campaña o fuente de Facebook que abrió el chat ("" si no hay). */
  campaignName: string;
  details: Record<string, unknown>;
  chatId: string;
  /** Ejecutivo en turno para este lead (null si no hay ejecutivos configurados). */
  executive: Executive | null;
}

function str(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string" && x.trim()).join("; ");
  return "";
}

export function buildLeadData(ls: LeadScoreWithChat): LeadData {
  const details = (ls.details && typeof ls.details === "object" ? ls.details : {}) as Record<string, unknown>;
  const { chat } = ls;
  const candidates = [chat.contact?.realName, chat.contact?.name, chat.name, str(details.nombre_real)];
  const leadName = candidates.find((n) => n && !isFallbackName(n, chat.remoteJid))?.trim() ?? "";
  return {
    leadName,
    phone: toColiblyPhone(chat.remoteJid),
    leadId: formatLeadId(chat.account.leadIdPrefix, chat.account.name, chat.contact?.leadNumber?.toString() ?? null),
    label: ls.label,
    score: ls.score,
    summary: ls.summary,
    scorerName: ls.scorer.name,
    accountName: chat.account.name,
    campaignName: "",
    details,
    chatId: chat.id,
    executive: null,
  };
}

async function resolveValue(source: string, lead: LeadData, fixedText: string): Promise<string> {
  switch (source) {
    case "lead_name": return lead.leadName;
    case "first_name": return lead.leadName.split(/\s+/)[0] ?? "";
    case "phone": return lead.phone;
    case "lead_id": return lead.leadId;
    case "label": return LABEL_TEXT[lead.label] ?? lead.label;
    case "score": return String(lead.score);
    case "summary": return lead.summary;
    case "producto_interes":
    case "necesidad_principal":
    case "proximos_pasos":
    case "urgencia":
    case "presupuesto":
      return str(lead.details[source]);
    case "account_name": return lead.accountName;
    case "campaign": return lead.campaignName;
    case "public_link": return publicChatUrl(await ensurePublicChatToken(lead.chatId));
    case "fixed": return fixedText;
    case "ejecutivo": return lead.executive ? `@${mentionNumber(lead.executive.phone)}` : "";
    case "ejecutivo_nombre": return lead.executive?.name ?? "";
    default: return "";
  }
}

export async function buildTemplateValues(mapping: TemplateValues | null, lead: LeadData): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, m] of Object.entries(mapping ?? {})) {
    const fallback = m.text?.trim() ?? "";
    const raw = await resolveValue(m.source, lead, fallback);
    // Meta rechaza un parámetro vacío: respaldo configurado o un guion.
    out[key] = sanitizeTemplateParam(raw) || sanitizeTemplateParam(fallback) || "-";
  }
  return out;
}

/**
 * Texto libre (números por QR) con variables {lead_name}, {summary}, etc.
 * Una línea cuyas variables vienen todas vacías se omite, para no mandar
 * "Presupuesto: " sin dato. Las llaves desconocidas se dejan tal cual.
 */
export async function renderMessageText(template: string, lead: LeadData): Promise<string> {
  const cache = new Map<string, string>();
  const valueOf = async (key: string) => {
    if (!cache.has(key)) cache.set(key, (await resolveValue(key, lead, "")).trim());
    return cache.get(key)!;
  };
  const known = new Set<string>(TEXT_VARIABLES.map((v) => v.value));
  const out: string[] = [];
  for (const raw of template.split(/\r?\n/)) {
    const keys = [...raw.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]).filter((k) => known.has(k));
    if (keys.length === 0) {
      out.push(raw);
      continue;
    }
    // En serie: public_link genera el token del chat y no debe correr dos veces a la vez.
    const values: string[] = [];
    for (const k of keys) values.push(await valueOf(k));
    if (values.every((v) => !v)) continue;
    let line = raw;
    for (const k of new Set(keys)) line = line.split(`{${k}}`).join(cache.get(k) || "-");
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, MESSAGE_TEXT_MAX);
}

/**
 * Toma el siguiente ejecutivo por turnos y avanza el contador (atómico).
 * `peek` solo dice quién sigue, sin avanzar (para la prueba).
 */
export async function nextExecutive(integration: ColiblyIntegration, peek = false): Promise<Executive | null> {
  const list = activeExecutives(parseExecutives(integration.executives));
  if (list.length === 0) return null;
  if (peek) return list[integration.executiveCursor % list.length];
  const updated = await prisma.coliblyIntegration.update({
    where: { id: integration.id },
    data: { executiveCursor: { increment: 1 } },
    select: { executiveCursor: true },
  });
  return list[(updated.executiveCursor - 1) % list.length];
}

/** Igual que nextExecutive, con el turno propio de una regla de reparto. */
async function nextRouteExecutive(route: ColiblyRoute, peek = false): Promise<Executive | null> {
  const list = activeExecutives(parseExecutives(route.executives));
  if (list.length === 0) return null;
  if (peek) return list[route.executiveCursor % list.length];
  const updated = await prisma.coliblyRoute.update({
    where: { id: route.id },
    data: { executiveCursor: { increment: 1 } },
    select: { executiveCursor: true },
  });
  return list[(updated.executiveCursor - 1) % list.length];
}

/** Las reglas solo aplican a números por QR que mandan a un grupo o chat fijo. */
export function usesRoutes(integration: ColiblyIntegration): boolean {
  return isQrChannel(integration.channelKind) && integration.recipientMode === "conversation";
}

export async function loadRoutes(integrationId: string): Promise<ColiblyRoute[]> {
  return prisma.coliblyRoute.findMany({ where: { integrationId }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] });
}

export interface Destination {
  route: ColiblyRoute | null;
  conversationId: string | null;
  conversationName: string | null;
  /** No coincide con ninguna regla y el envío no manda "todo lo demás". */
  skip?: boolean;
  /** No coincide con ninguna regla y va por reparto parejo: falta resolverlo con balancedDestination(). */
  balance?: boolean;
  /** Ejecutivo ya elegido por el reparto parejo (null = nadie activo). Sin definir = el del turno. */
  executive?: Executive | null;
}

/** Grupo al que va un lead: el de la regla que coincide o, si ninguna, el del envío. */
export function destinationFor(
  integration: ColiblyIntegration,
  routes: ColiblyRoute[],
  lead: { campaignName: string; accountId: string; detected?: string | null },
): Destination {
  const route = usesRoutes(integration) ? matchRoute(routes, lead) : null;
  if (route) return { route, conversationId: route.conversationId, conversationName: route.conversationName };
  const fallback = parseFallbackMode(integration.fallbackMode);
  if (usesRoutes(integration) && fallback !== "send" && routes.length > 0) {
    return { route: null, conversationId: null, conversationName: null, ...(fallback === "skip" ? { skip: true } : { balance: true }) };
  }
  return usesRoutes(integration)
    ? { route: null, conversationId: integration.conversationId, conversationName: integration.conversationName }
    : { route: null, conversationId: null, conversationName: null };
}

/**
 * Destino de un lead por reparto parejo: el ejecutivo activo de las reglas con
 * menos leads en los últimos BALANCE_DAYS días (cuentan todos los que recibió,
 * también los de campaña), en el grupo de su regla. No mueve el turno de la
 * regla. Las fallas cuentan: si no, una racha de errores de Colibly le
 * asignaría todos los leads a la misma persona.
 */
export async function balancedDestination(integration: ColiblyIntegration, routes: ColiblyRoute[]): Promise<Destination> {
  const candidates = balanceCandidates(routes);
  const rows = candidates.length
    ? await prisma.coliblyLeadPush.groupBy({
        by: ["executivePhone"],
        where: {
          integrationId: integration.id,
          executivePhone: { in: candidates.map((c) => c.executive.phone) },
          status: { not: "SKIPPED" },
          createdAt: { gte: new Date(Date.now() - BALANCE_DAYS * 86_400_000) },
        },
        _count: { _all: true },
        _max: { createdAt: true },
      })
    : [];
  const loads = new Map(rows.map((r) => [r.executivePhone ?? "", { count: r._count._all, lastAt: r._max.createdAt?.getTime() ?? 0 }]));
  const pick = pickBalanced(candidates, loads);
  // Todos en pausa: se manda sin arrobar a nadie, como en las reglas.
  const target = pick?.route ?? (integration.conversationId ? integration : routes[0]);
  return {
    route: null,
    conversationId: target?.conversationId ?? null,
    conversationName: target?.conversationName ?? null,
    balance: true,
    executive: pick?.executive ?? null,
  };
}

/** Ejecutivo del destino: el del reparto parejo o el que sigue en turno (regla o envío). `peek` no avanza el turno. */
export async function executiveFor(integration: ColiblyIntegration, dest: Destination, peek = false): Promise<Executive | null> {
  if (dest.executive !== undefined) return dest.executive;
  return dest.route ? nextRouteExecutive(dest.route, peek) : nextExecutive(integration, peek);
}

export async function campaignNameOf(chatId: string): Promise<string> {
  return (await fetchChatAttributions([chatId])).get(chatId)?.name ?? "";
}

function executiveOf(push: ColiblyLeadPush): Executive | null {
  return push.executivePhone ? { name: push.executiveName ?? "", phone: push.executivePhone } : null;
}

/**
 * Cuentas cuyos leads manda este envío. Con cuentas elegidas, esas; sin
 * ninguna, todas las que no tenga asignadas otro envío encendido.
 */
export async function scopeAccountIds(integration: ColiblyIntegration): Promise<string[]> {
  const own = await getUserAccountIds(integration.userId);
  if (integration.accountIds.length) return own.filter((id) => integration.accountIds.includes(id));
  const others = await prisma.coliblyIntegration.findMany({
    where: { userId: integration.userId, enabled: true, id: { not: integration.id } },
    select: { accountIds: true },
  });
  const taken = new Set(others.flatMap((o) => o.accountIds));
  return own.filter((id) => !taken.has(id));
}

/** Valida que la configuración alcance para enviar. Devuelve el motivo si no. */
export function configProblem(integration: ColiblyIntegration): string | null {
  if (!integration.apiKey) return "Falta la llave de API de Colibly";
  if (integration.labels.length === 0) return "No hay calificaciones seleccionadas";
  if (!integration.channelId) return "Falta elegir el número de Colibly";
  if (isQrChannel(integration.channelKind)) {
    if (!integration.messageText?.trim()) return "Falta el texto del mensaje";
    if (integration.recipientMode === "fixed") return "Un número por QR no puede escribirle primero a un teléfono: elige un grupo o chat existente";
    // Con "no se mandan" o "reparto parejo", el grupo del envío no se usa.
    if (integration.recipientMode === "conversation" && !integration.conversationId && parseFallbackMode(integration.fallbackMode) === "send") {
      return "Falta elegir el grupo para los leads que no cumplen ninguna regla";
    }
  } else {
    if (!integration.templateName) return "Falta elegir la plantilla";
    if (integration.recipientMode === "fixed" && !integration.fixedPhone) return "Falta el número fijo de destino";
    if (integration.recipientMode === "conversation") return "Elige un destinatario válido para este número";
  }
  return null;
}

/**
 * Conversación del lead en el número por QR. Por QR no se puede abrir una
 * conversación nueva, así que si el lead nunca habló con ese número no hay
 * a dónde mandarle (falla definitiva, sin reintento automático).
 */
async function leadConversationId(apiKey: string, channelId: string, phone: string): Promise<string> {
  const contact = await colibly.findContactByPhone(apiKey, phone);
  const conv = contact ? (await colibly.conversations(apiKey, { channelId, contactId: contact.id, limit: 1 })).data[0] : null;
  if (!conv) {
    throw new ColiblyError(
      "El lead no tiene conversación con ese número de Colibly (por QR no se le puede escribir primero)",
      422,
      "no_conversation",
      null,
    );
  }
  return conv.id;
}

/** Manda el mensaje configurado (plantilla o texto por QR). Devuelve el id del mensaje. */
export async function sendConfiguredMessage(
  apiKey: string,
  integration: ColiblyIntegration,
  lead: LeadData,
  idempotencyKey?: string,
  override?: { phone?: string; conversationId?: string },
): Promise<string> {
  const channelId = integration.channelId;
  if (!channelId) throw new ColiblyError("Falta elegir el número de Colibly", 400, "invalid_config", null);

  if (isQrChannel(integration.channelKind)) {
    let conversationId = override?.conversationId ?? null;
    if (!conversationId) {
      if (integration.recipientMode === "conversation") conversationId = integration.conversationId;
      else if (integration.recipientMode === "lead") conversationId = await leadConversationId(apiKey, channelId, lead.phone);
    }
    const text = await renderMessageText(integration.messageText ?? "", lead);
    if (!conversationId || !text) throw new ColiblyError("Configuración de mensaje incompleta", 400, "invalid_config", null);
    const msg = await colibly.sendText(apiKey, { conversationId, text }, idempotencyKey);
    return msg.id;
  }

  const to = override?.phone
    ?? (integration.recipientMode === "fixed"
      ? (integration.fixedPhone ? toColiblyPhone(integration.fixedPhone) : null)
      : lead.phone);
  if (!to || !integration.templateName) {
    throw new ColiblyError("Configuración de mensaje incompleta", 400, "invalid_config", null);
  }
  const values = await buildTemplateValues(integration.templateValues as TemplateValues | null, lead);
  const msg = await colibly.sendTemplate(
    apiKey,
    {
      channelId,
      to,
      template: { name: integration.templateName, language: integration.templateLanguage || undefined, values },
    },
    idempotencyKey,
  );
  return msg.id;
}

/** Ejecuta los pasos pendientes de un envío. Lanza ColiblyError si algo falla. */
async function runPush(
  apiKey: string,
  integration: ColiblyIntegration,
  push: ColiblyLeadPush,
  lead: LeadData,
): Promise<void> {
  if (push.coliblyMessageId) return;
  // QR a grupo: al grupo que se eligió al crear el envío (regla o "todo lo demás").
  const override = usesRoutes(integration) && push.conversationId ? { conversationId: push.conversationId } : undefined;
  const messageId = await sendConfiguredMessage(apiKey, integration, lead, `wab-${push.id}-message`, override);
  await prisma.coliblyLeadPush.update({ where: { id: push.id }, data: { coliblyMessageId: messageId } });
}

function describeError(err: unknown): string {
  if (err instanceof ColiblyError) {
    const meta = err.details?.metaCode ? ` (Meta ${String(err.details.metaCode)})` : "";
    return `${err.status ?? "red"} ${err.code ?? ""}: ${err.message}${meta}`.replace(/\s+:/, ":").slice(0, 500);
  }
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

async function processOne(
  apiKey: string,
  integration: ColiblyIntegration,
  push: ColiblyLeadPush,
  lead: LeadData,
): Promise<{ ok: boolean; authError: boolean; error?: string }> {
  try {
    await runPush(apiKey, integration, push, lead);
    await prisma.coliblyLeadPush.update({
      where: { id: push.id },
      data: { status: "SENT", sentAt: new Date(), error: null, attempts: { increment: 1 } },
    });
    return { ok: true, authError: false };
  } catch (err) {
    const error = describeError(err);
    const retryable = err instanceof ColiblyError ? err.retryable : true;
    await prisma.coliblyLeadPush.update({
      where: { id: push.id },
      data: { status: "FAILED", error, retryable, attempts: { increment: 1 } },
    });
    return { ok: false, authError: err instanceof ColiblyError && err.isAuthError, error };
  }
}

async function loadLeadForChat(chatId: string, integration: ColiblyIntegration): Promise<LeadScoreWithChat | null> {
  return prisma.wALeadScore.findFirst({
    where: {
      chatId,
      label: { in: integration.labels },
      ...(integration.scorerIds.length ? { scorerId: { in: integration.scorerIds } } : {}),
    },
    orderBy: { score: "desc" },
    include: LEAD_INCLUDE,
  });
}

export interface RunSummary {
  sent: number;
  failed: number;
  skipped: string | null;
}

export async function runColiblyIntegration(integration: ColiblyIntegration): Promise<RunSummary> {
  const problem = configProblem(integration);
  if (problem) return { sent: 0, failed: 0, skipped: problem };
  const apiKey = decrypt(integration.apiKey!);

  const accountIds = await scopeAccountIds(integration);
  if (accountIds.length === 0) return { sent: 0, failed: 0, skipped: "Sin cuentas de WhatsApp en el alcance" };

  const routes = usesRoutes(integration) ? await loadRoutes(integration.id) : [];
  const now = Date.now();
  let sent = 0;
  let failed = 0;
  let lastError: string | null = null;
  let budget = BATCH_SIZE;

  // 1) Reintentos: pendientes (manuales) y fallas transitorias ya enfriadas.
  const retries = await prisma.coliblyLeadPush.findMany({
    where: {
      integrationId: integration.id,
      OR: [
        { status: "PENDING", updatedAt: { lt: new Date(now - 60_000) } },
        { status: "FAILED", retryable: true, attempts: { lt: MAX_ATTEMPTS }, updatedAt: { lt: new Date(now - RETRY_AFTER_MS) } },
      ],
    },
    orderBy: { updatedAt: "asc" },
    take: budget,
  });

  for (const push of retries) {
    const ls = await loadLeadForChat(push.chatId, integration);
    if (!ls || ls.chat.contact?.blockedAt) {
      await prisma.coliblyLeadPush.update({
        where: { id: push.id },
        data: { status: "FAILED", retryable: false, error: "El lead ya no cumple los criterios (recalificado o bloqueado)" },
      });
      continue;
    }
    const lead = { ...buildLeadData(ls), campaignName: push.campaignName ?? "", executive: executiveOf(push) };
    const r = await processOne(apiKey, integration, push, lead);
    budget--;
    if (r.ok) sent++;
    else {
      failed++;
      lastError = r.error ?? null;
      if (r.authError) return finish(integration, sent, failed, lastError, true);
    }
    await sleep(PAUSE_BETWEEN_LEADS_MS);
  }

  // 2) Leads nuevos: calificados en las etiquetas elegidas y aún sin envío.
  if (budget > 0) {
    const candidates = await prisma.wALeadScore.findMany({
      where: {
        label: { in: integration.labels },
        ...(integration.scorerIds.length ? { scorerId: { in: integration.scorerIds } } : {}),
        ...(!integration.includeExisting && integration.activatedAt ? { updatedAt: { gte: integration.activatedAt } } : {}),
        chat: {
          accountId: { in: accountIds },
          isGroup: false,
          OR: [{ contact: null }, { contact: { blockedAt: null } }],
          // Una sola vez por chat entre TODOS los envíos del admin: si una cuenta
          // cambia de envío, sus leads ya mandados no se repiten en el nuevo. Un
          // SKIPPED de otro envío no cuenta (ese envío no lo mandó); uno de este
          // mismo envío sí, o volvería a salir en cada corrida.
          AND: [
            { coliblyPushes: { none: { integration: { userId: integration.userId }, status: { not: "SKIPPED" } } } },
            { coliblyPushes: { none: { integrationId: integration.id } } },
          ],
        },
      },
      orderBy: { updatedAt: "asc" },
      take: CANDIDATE_POOL,
      include: LEAD_INCLUDE,
    });

    const attributions = await fetchChatAttributions(candidates.map((c) => c.chatId));
    const seen = new Set<string>();
    for (const ls of candidates) {
      if (budget <= 0) break;
      if (seen.has(ls.chatId)) continue; // un chat puede tener varios calificadores
      seen.add(ls.chatId);
      const lead = { ...buildLeadData(ls), campaignName: attributions.get(ls.chatId)?.name ?? "" };
      let dest = destinationFor(integration, routes, {
        campaignName: lead.campaignName,
        accountId: ls.chat.accountId,
        detected: detectedTextOf(ls.details),
      });
      if (dest.balance) dest = await balancedDestination(integration, routes);

      // No coincide con ninguna regla: se registra como omitido (sin llamar a
      // Colibly ni gastar turno) para que no vuelva a evaluarse cada corrida.
      if (dest.skip) {
        try {
          await prisma.coliblyLeadPush.create({
            data: {
              integrationId: integration.id,
              chatId: ls.chatId,
              scorerId: ls.scorerId,
              label: ls.label,
              score: ls.score,
              phone: lead.phone,
              campaignName: lead.campaignName || null,
              status: "SKIPPED",
              retryable: false,
              error: lead.campaignName ? "La campaña no coincide con ninguna regla" : "Sin campaña: no coincide con ninguna regla",
            },
          });
        } catch (err) {
          if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
        }
        continue;
      }

      let push: ColiblyLeadPush;
      try {
        push = await prisma.coliblyLeadPush.create({
          data: {
            integrationId: integration.id,
            chatId: ls.chatId,
            scorerId: ls.scorerId,
            label: ls.label,
            score: ls.score,
            phone: lead.phone,
            campaignName: lead.campaignName || null,
            routeId: dest.route?.id ?? null,
            routeName: dest.route?.name ?? (dest.balance ? BALANCE_NAME : null),
            conversationId: dest.conversationId,
            conversationName: dest.conversationName,
          },
        });
      } catch (err) {
        // P2002: otra corrida ya lo tomó — el @@unique es justo la garantía de "una sola vez".
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") continue;
        throw err;
      }

      // El turno se toma solo cuando el envío ya es nuestro, para no saltarse a nadie.
      lead.executive = await executiveFor(integration, dest);
      if (lead.executive) {
        push = await prisma.coliblyLeadPush.update({
          where: { id: push.id },
          data: { executiveName: lead.executive.name || null, executivePhone: lead.executive.phone },
        });
      }

      const r = await processOne(apiKey, integration, push, lead);
      budget--;
      if (r.ok) sent++;
      else {
        failed++;
        lastError = r.error ?? null;
        if (r.authError) return finish(integration, sent, failed, lastError, true);
      }
      await sleep(PAUSE_BETWEEN_LEADS_MS);
    }
  }

  return finish(integration, sent, failed, lastError, false);
}

async function finish(
  integration: ColiblyIntegration,
  sent: number,
  failed: number,
  lastError: string | null,
  authError: boolean,
): Promise<RunSummary> {
  await prisma.coliblyIntegration.update({
    where: { id: integration.id },
    data: {
      lastRunAt: new Date(),
      ...(lastError || sent > 0 ? { lastError } : {}),
      // Llave revocada o sin permisos: apagar en vez de fallar cada 5 minutos.
      ...(authError ? { enabled: false } : {}),
    },
  });

  if (authError || failed > 0) {
    const title = authError
      ? `Envío a Colibly desactivado: ${integration.name}`
      : `Fallaron envíos a Colibly: ${integration.name}`;
    const recent = await prisma.notification.findFirst({
      where: { userId: integration.userId, title, createdAt: { gt: new Date(Date.now() - 6 * 3600_000) } },
      select: { id: true },
    });
    if (!recent) {
      await prisma.notification.create({
        data: {
          userId: integration.userId,
          type: "SYSTEM_ISSUE",
          title,
          body: authError
            ? `Colibly rechazó la llave de API: ${lastError}. Actualízala y vuelve a encender el envío.`
            : `${failed} lead(s) no se pudieron enviar. Último error: ${lastError}`,
          link: "/configuracion/colibly",
        },
      });
    }
  }

  return { sent, failed, skipped: null };
}

export async function processColiblyPushTick(): Promise<void> {
  const integrations = await prisma.coliblyIntegration.findMany({ where: { enabled: true } });
  for (const integration of integrations) {
    try {
      const r = await runColiblyIntegration(integration);
      if (r.sent || r.failed) console.log(`[colibly-push] ${integration.name} (${integration.id}): ${r.sent} enviados, ${r.failed} con error`);
      if (r.skipped) {
        await prisma.coliblyIntegration.update({
          where: { id: integration.id },
          data: { lastRunAt: new Date(), lastError: r.skipped },
        });
      }
    } catch (err) {
      console.error(`[colibly-push] Error en la integración ${integration.id}:`, err);
    }
  }
}
