// Envío de leads calificados a Colibly. Lo corre el worker colibly-push
// (tick cada 5 min + "Ejecutar ahora" desde /configuracion/colibly).
//
// Por cada lead: contacto en Colibly (con etiquetas/etapa) → nota interna con
// el análisis del calificador → plantilla de WhatsApp. Cada paso ya hecho se
// guarda en ColiblyLeadPush, así un reintento retoma donde se quedó y nunca
// repite la nota ni el mensaje (el mensaje además lleva Idempotency-Key).
import { Prisma, type ColiblyIntegration, type ColiblyLeadPush } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto";
import { getUserAccountIds } from "@/lib/shared-accounts";
import { formatLeadId } from "@/lib/whatsapp/lead-id";
import { isFallbackName } from "@/lib/whatsapp/contact-name";
import { ensurePublicChatToken, publicChatUrl } from "@/lib/whatsapp/chat-public-link";
import { ColiblyError, colibly, upsertColiblyContact } from "./client";
import {
  LABEL_TEXT,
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
  details: Record<string, unknown>;
  chatId: string;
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
    details,
    chatId: chat.id,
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
    case "public_link": return publicChatUrl(await ensurePublicChatToken(lead.chatId));
    case "fixed": return fixedText;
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

function line(label: string, value: string): string | null {
  return value ? `${label}: ${value}` : null;
}

export async function buildNote(lead: LeadData): Promise<string> {
  const d = lead.details;
  const lines: (string | null)[] = [
    "Lead calificado enviado desde WAB",
    `Cuenta: ${lead.accountName}`,
    line("ID de lead", lead.leadId),
    `Calificación: ${LABEL_TEXT[lead.label] ?? lead.label} (${lead.score}/100) · ${lead.scorerName}`,
    "",
    `Resumen: ${lead.summary}`,
    line("Necesidad", str(d.necesidad_principal)),
    line("Producto de interés", str(d.producto_interes)),
    line("Presupuesto", str(d.presupuesto)),
    line("Urgencia", str(d.urgencia)),
    line("Señales de compra", str(d.senales_compra)),
    line("Objeciones/dudas", str(d.objeciones_dudas)),
    line("Próximos pasos", str(d.proximos_pasos)),
    "",
    `Conversación: ${publicChatUrl(await ensurePublicChatToken(lead.chatId))}`,
  ];
  return lines.filter((l): l is string => l !== null).join("\n").slice(0, 4000);
}

/** Destino del mensaje según la configuración; null = no hay a quién mandar. */
function recipientFor(integration: ColiblyIntegration, lead: LeadData): string | null {
  if (integration.recipientMode === "fixed") {
    return integration.fixedPhone ? toColiblyPhone(integration.fixedPhone) : null;
  }
  return lead.phone;
}

/** Valida que la configuración alcance para enviar. Devuelve el motivo si no. */
export function configProblem(integration: ColiblyIntegration): string | null {
  if (!integration.apiKey) return "Falta la llave de API de Colibly";
  if (integration.labels.length === 0) return "No hay calificaciones seleccionadas";
  if (integration.sendMessage) {
    if (!integration.channelId) return "Falta elegir el número de Colibly";
    if (!integration.templateName) return "Falta elegir la plantilla";
    if (integration.recipientMode === "fixed" && !integration.fixedPhone) return "Falta el número fijo de destino";
  }
  return null;
}

/** Ejecuta los pasos pendientes de un envío. Lanza ColiblyError si algo falla. */
async function runPush(
  apiKey: string,
  integration: ColiblyIntegration,
  push: ColiblyLeadPush,
  lead: LeadData,
): Promise<void> {
  let contactId = push.coliblyContactId;
  if (!contactId) {
    contactId = await upsertColiblyContact(
      apiKey,
      { phone: lead.phone, name: lead.leadName || null, tags: integration.tags, stageId: integration.stageId },
      `wab-${push.id}-contact`,
    );
    await prisma.coliblyLeadPush.update({ where: { id: push.id }, data: { coliblyContactId: contactId } });
  }

  if (integration.addNote && !push.coliblyNoteId) {
    const note = await colibly.addNote(apiKey, contactId, await buildNote(lead));
    await prisma.coliblyLeadPush.update({ where: { id: push.id }, data: { coliblyNoteId: note.id } });
  }

  if (integration.sendMessage && !push.coliblyMessageId) {
    const to = recipientFor(integration, lead);
    if (!to || !integration.channelId || !integration.templateName) {
      throw new ColiblyError("Configuración de mensaje incompleta", 400, "invalid_config", null);
    }
    const values = await buildTemplateValues(integration.templateValues as TemplateValues | null, lead);
    const msg = await colibly.sendTemplate(
      apiKey,
      {
        channelId: integration.channelId,
        to,
        template: {
          name: integration.templateName,
          language: integration.templateLanguage || undefined,
          values,
        },
      },
      `wab-${push.id}-message`,
    );
    await prisma.coliblyLeadPush.update({ where: { id: push.id }, data: { coliblyMessageId: msg.id } });
  }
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

  const ownAccounts = await getUserAccountIds(integration.userId);
  const accountIds = integration.accountIds.length
    ? integration.accountIds.filter((id) => ownAccounts.includes(id))
    : ownAccounts;
  if (accountIds.length === 0) return { sent: 0, failed: 0, skipped: "Sin cuentas de WhatsApp en el alcance" };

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
    const r = await processOne(apiKey, integration, push, buildLeadData(ls));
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
          coliblyPushes: { none: { integrationId: integration.id } },
        },
      },
      orderBy: { updatedAt: "asc" },
      take: CANDIDATE_POOL,
      include: LEAD_INCLUDE,
    });

    const seen = new Set<string>();
    for (const ls of candidates) {
      if (budget <= 0) break;
      if (seen.has(ls.chatId)) continue; // un chat puede tener varios calificadores
      seen.add(ls.chatId);
      const lead = buildLeadData(ls);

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
          },
        });
      } catch (err) {
        // P2002: otra corrida ya lo tomó — el @@unique es justo la garantía de "una sola vez".
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") continue;
        throw err;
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
    const title = authError ? "Envío a Colibly desactivado" : "Fallaron envíos a Colibly";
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
      if (r.sent || r.failed) console.log(`[colibly-push] ${integration.userId}: ${r.sent} enviados, ${r.failed} con error`);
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
