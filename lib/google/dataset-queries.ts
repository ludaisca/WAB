// Construye las filas de cada dataset exportable (ver SheetExport en
// prisma/schema.prisma). LEAD_SCORES/CAMPAIGN_RESULTS son el mismo cuerpo que
// tenía lib/google/sheets-sync.ts antes de generalizarse, ahora parametrizado
// con filtros por exportación. Cada función recibe `accountIds` YA
// intersectado con getUserAccountIds() por el caller (lib/google/sheet-export-runner.ts)
// — ninguna de estas funciones debe volver a ampliar ese scope.

import type { ChatStatus, LeadStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { fetchChatAttributions, fetchLastInboundMessages } from "@/lib/whatsapp/chat-attribution";
import { fetchColiblyAssignments } from "@/lib/colibly/assignments";
import { chatAccessWhere, getChatVisibilityFilter } from "@/lib/whatsapp/chat-visibility";
import { ensurePublicChatTokensForChats, publicChatUrl } from "@/lib/whatsapp/chat-public-link";
import {
  type LeadScoreRow,
  type CampaignResultRow,
  type CampaignResultStatus,
  type ChatExportRow,
  type ContactExportRow,
} from "@/lib/whatsapp/export-columns";

export interface LeadScoresFilters {
  accountIds?: string[];
  scorerIds?: string[];
  labels?: string[];
  tagIds?: string[];
  dateFrom?: string;
  dateTo?: string;
}

export interface CampaignResultsFilters {
  accountIds?: string[];
  // Ids de WACampaign (origen manual) y/o LeadSheetSource (origen automatización)
  // mezclados en un solo array — cada fila se filtra contra el id de su propio
  // origen, ver el uso de campaignIds abajo.
  campaignIds?: string[];
  origins?: ("manual" | "automatizacion")[];
  statuses?: CampaignResultStatus[];
  dateFrom?: string;
  dateTo?: string;
}

export interface ChatsFilters {
  accountIds?: string[];
  statuses?: ChatStatus[];
  tagIds?: string[];
  dateFrom?: string;
  dateTo?: string;
}

export interface ContactsFilters {
  accountIds?: string[];
  tagIds?: string[];
  leadStatuses?: LeadStatus[];
  dateFrom?: string;
  dateTo?: string;
}

function dateRange(dateFrom?: string, dateTo?: string): { gte?: Date; lte?: Date } | undefined {
  if (!dateFrom && !dateTo) return undefined;
  return {
    ...(dateFrom ? { gte: new Date(dateFrom) } : {}),
    ...(dateTo ? { lte: new Date(`${dateTo}T23:59:59.999Z`) } : {}),
  };
}

// Paginación opcional para la exportación a Google Sheets. El sync corre dentro
// del proceso de Next (ver instrumentation.ts), así que materializar decenas de
// miles de filas de una sola vez bloqueaba el event loop y tumbaba el health
// check. Con `page` el runner pide lotes y escribe en la hoja por partes.
// Los builders siempre ordenan con un desempate por `id` para que la
// paginación sea estable (sin él, dos filas con el mismo timestamp podían
// repetirse o saltarse entre lotes).
export interface ExportPage {
  skip?: number;
  take?: number;
}

function pageParams(page?: ExportPage): { skip?: number; take?: number } {
  if (!page) return {};
  return {
    ...(page.skip ? { skip: page.skip } : {}),
    ...(page.take ? { take: page.take } : {}),
  };
}

const LEAD_SHEET_STATUS_MAP: Record<string, CampaignResultStatus> = {
  sent: "SENT",
  delivered: "DELIVERED",
  read: "READ",
  failed: "FAILED",
  skipped: "SKIPPED",
};

export async function buildLeadScoreRows(
  userId: string,
  role: string | undefined,
  accountIds: string[],
  filters: LeadScoresFilters,
  page?: ExportPage,
  options: { includePublicLink?: boolean } = {}
): Promise<LeadScoreRow[]> {
  const updatedAt = dateRange(filters.dateFrom, filters.dateTo);
  // Igual que en GET /api/whatsapp/lead-scores: sin esto, un export configurado
  // por un user/ejecutivo con hideUnattributedChats activo filtraría por cuenta
  // pero no por visibilidad, exportando a Sheets chats que su propio inbox esconde.
  const visibility = await getChatVisibilityFilter(userId, role, accountIds);

  const scores = await prisma.wALeadScore.findMany({
    where: {
      chat: {
        accountId: { in: accountIds },
        ...(visibility ? { AND: [visibility] } : {}),
        ...(filters.tagIds?.length ? { chatTags: { some: { tagId: { in: filters.tagIds } } } } : {}),
      },
      ...(filters.scorerIds?.length ? { scorerId: { in: filters.scorerIds } } : {}),
      ...(filters.labels?.length ? { label: { in: filters.labels } } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    },
    include: {
      scorer: { select: { id: true, name: true } },
      chat: {
        select: {
          id: true,
          name: true,
          remoteJid: true,
          status: true,
          accountId: true,
          account: { select: { id: true, name: true, origen: true, leadIdPrefix: true } },
          contact: { select: { realName: true, leadNumber: true } },
          publicShareToken: true,
          chatTags: { select: { tag: { select: { name: true } } } },
        },
      },
    },
    // Cronológico y estable: createdAt nunca cambia al recalificar (ver upsert()
    // en lib/whatsapp/lead-scoring.ts), a diferencia de score/updatedAt. Ordenar
    // por score reordenaba filas en cada recalificación (el tick corre cada 5
    // min), lo que hacía parecer que el formato manual (colores por lead) se
    // perdía al sincronizar — en realidad el color se quedaba anclado a la fila
    // vieja mientras los datos del lead se movían a otra.
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    ...pageParams(page),
  });

  // El link público solo se genera si la exportación va a escribir esa columna.
  // Antes se generaba siempre: un UPDATE por chat (hasta ~12k en el export
  // completo) dentro del job de sync, y de paso creaba links públicos que nadie
  // había pedido. El runner pasa includePublicLink=false cuando la columna no
  // está seleccionada. Ver lib/google/sheet-export-runner.ts.
  const includePublicLink = options.includePublicLink !== false;
  // Un token por chat, no por score — un mismo chat puede tener varios
  // WALeadScore (uno por calificador) y todos deben apuntar al mismo link.
  const tokens = includePublicLink
    ? await ensurePublicChatTokensForChats(
        scores.map((s) => ({ id: s.chat.id, publicShareToken: s.chat.publicShareToken }))
      )
    : new Map<string, string>();

  // Batching manual en vez de un `messages: CHAT_ATTRIBUTION_MESSAGE_QUERY`
  // anidado en el select de arriba — ver el comentario de fetchChatAttributions
  // sobre por qué ese patrón revienta con datasets grandes.
  const attributions = await fetchChatAttributions(scores.map((s) => s.chat.id));
  // Un lookup por chat, no por score — mismo motivo que attributions/tokens.
  const lastInbound = await fetchLastInboundMessages(scores.map((s) => s.chat.id));
  const coliblyExecutives = await fetchColiblyAssignments(scores.map((s) => s.chat.id));

  return scores.map((s) => {
    const { publicShareToken, contact, chatTags, ...chatRest } = s.chat;
    const token = tokens.get(s.chat.id);
    return {
      id: s.id,
      score: s.score,
      label: s.label,
      summary: s.summary,
      reasons: s.reasons,
      details: s.details as LeadScoreRow["details"],
      updatedAt: s.updatedAt.toISOString(),
      scorer: s.scorer,
      campaign: attributions.get(s.chat.id) ?? null,
      chat: {
        ...chatRest,
        contact: contact ? { ...contact, leadNumber: contact.leadNumber.toString() } : null,
        publicLink: token ? publicChatUrl(token) : "",
        lastInboundAt: lastInbound.get(s.chat.id)?.toISOString() ?? null,
        tags: chatTags.map((ct) => ct.tag.name),
        coliblyExecutive: coliblyExecutives.get(s.chat.id) ?? "",
      },
    };
  });
}

export async function buildCampaignResultRows(
  accountIds: string[],
  filters: CampaignResultsFilters,
  page?: ExportPage
): Promise<CampaignResultRow[]> {
  const includeManual = !filters.origins?.length || filters.origins.includes("manual");
  const includeAutomation = !filters.origins?.length || filters.origins.includes("automatizacion");

  // RecipientStatus (WACampaignRecipient) no tiene "SKIPPED" — ese estado solo
  // existe para LeadSheetImportedRow. Si el usuario filtró exclusivamente por
  // "SKIPPED", el resultado correcto es CERO filas manuales, no "sin filtro"
  // (un `in: []` en Prisma no matchea nada, a propósito).
  const recipientStatuses = filters.statuses?.filter((s): s is Exclude<CampaignResultStatus, "SKIPPED"> => s !== "SKIPPED");

  const manualRows: CampaignResultRow[] = includeManual
    ? (
        await prisma.wACampaignRecipient.findMany({
          where: {
            campaign: { waAccountId: { in: accountIds } },
            ...(filters.campaignIds?.length ? { campaignId: { in: filters.campaignIds } } : {}),
            ...(filters.statuses?.length ? { status: { in: recipientStatuses ?? [] } } : {}),
            ...(dateRange(filters.dateFrom, filters.dateTo) ? { sentAt: dateRange(filters.dateFrom, filters.dateTo) } : {}),
          },
          include: {
            campaign: {
              select: { name: true, waTemplate: { select: { name: true } }, waAccount: { select: { origen: true } } },
            },
          },
          orderBy: [{ sentAt: "desc" }, { id: "asc" }],
          ...pageParams(page),
        })
      ).map((r) => ({
        origin: "manual" as const,
        campaignName: r.campaign.name,
        templateName: r.campaign.waTemplate.name,
        accountOrigen: r.campaign.waAccount.origen,
        phoneNumber: r.phoneNumber,
        contactName: r.contactName,
        status: r.status,
        errorMessage: r.errorMessage,
        sentAt: r.sentAt?.toISOString() ?? null,
        deliveredAt: r.deliveredAt?.toISOString() ?? null,
        readAt: r.readAt?.toISOString() ?? null,
      }))
    : [];

  // "seeded" nunca se envió — no es un resultado de envío, se excluye siempre.
  const statusFilter = filters.statuses?.length
    ? { status: { in: filters.statuses.map((s) => s.toLowerCase()).filter((s) => s !== "seeded") } }
    : { status: { not: "seeded" } };

  const automationRows: CampaignResultRow[] = includeAutomation
    ? (
        await prisma.leadSheetImportedRow.findMany({
          where: {
            source: { waAccountId: { in: accountIds } },
            ...(filters.campaignIds?.length ? { sourceId: { in: filters.campaignIds } } : {}),
            ...statusFilter,
            ...(dateRange(filters.dateFrom, filters.dateTo) ? { importedAt: dateRange(filters.dateFrom, filters.dateTo) } : {}),
          },
          include: {
            source: {
              select: { name: true, waTemplate: { select: { name: true } }, waAccount: { select: { origen: true } } },
            },
          },
          orderBy: [{ importedAt: "desc" }, { id: "asc" }],
          ...pageParams(page),
        })
      ).map((r) => ({
        origin: "automatizacion" as const,
        campaignName: r.source.name,
        templateName: r.source.waTemplate.name,
        accountOrigen: r.source.waAccount.origen,
        phoneNumber: r.phoneNumber,
        contactName: r.contactName,
        status: LEAD_SHEET_STATUS_MAP[r.status] ?? "FAILED",
        errorMessage: r.errorMessage,
        sentAt: r.status === "skipped" ? null : r.importedAt.toISOString(),
        deliveredAt: r.deliveredAt?.toISOString() ?? null,
        readAt: r.readAt?.toISOString() ?? null,
      }))
    : [];

  return [...manualRows, ...automationRows];
}

// Único dataset que necesita `role` — pasa por chatAccessWhere() para respetar
// WAAccount.hideUnattributedChats igual que el resto de rutas por-chat de la app.
export async function buildChatRows(
  userId: string,
  role: string | undefined,
  accountIds: string[],
  filters: ChatsFilters,
  page?: ExportPage
): Promise<ChatExportRow[]> {
  const base = await chatAccessWhere(userId, role);
  const lastMessageAt = dateRange(filters.dateFrom, filters.dateTo);

  const chats = await prisma.wAChat.findMany({
    // `base` ya trae su propio `accountId` (recién recalculado por
    // chatAccessWhere) — anidarlo dentro de AND en vez de spread evita que la
    // key `accountId` de abajo lo pise silenciosamente y descarte la
    // revalidación de cuentas compartidas revocadas.
    where: {
      AND: [
        base,
        { accountId: { in: accountIds } },
        ...(filters.statuses?.length ? [{ status: { in: filters.statuses } }] : []),
        ...(filters.tagIds?.length ? [{ chatTags: { some: { tagId: { in: filters.tagIds } } } }] : []),
        ...(lastMessageAt ? [{ lastMessageAt }] : []),
      ],
    },
    select: {
      id: true,
      name: true,
      remoteJid: true,
      status: true,
      createdAt: true,
      lastMessageAt: true,
      account: { select: { id: true, name: true, origen: true } },
      assignedTo: { select: { name: true } },
      contact: { select: { realName: true } },
      chatTags: { select: { tag: { select: { name: true } } } },
    },
    orderBy: [{ lastMessageAt: "desc" }, { id: "asc" }],
    ...pageParams(page),
  });

  // Batching manual en vez de un `messages: CHAT_ATTRIBUTION_MESSAGE_QUERY`
  // anidado en el select de arriba — ese patrón revienta con "Query parameter
  // limit exceeded" apenas el where matchea varios miles de chats (Prisma no
  // puede partir en lotes una relación cargada con filtros de negación). Ver
  // el comentario de fetchChatAttributions.
  const attributions = await fetchChatAttributions(chats.map((c) => c.id));
  const coliblyExecutives = await fetchColiblyAssignments(chats.map((c) => c.id));

  return chats.map((c) => ({
    id: c.id,
    name: c.name,
    remoteJid: c.remoteJid,
    status: c.status,
    createdAt: c.createdAt.toISOString(),
    lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
    account: c.account,
    assignedTo: c.assignedTo,
    contact: c.contact,
    tags: c.chatTags.map((ct) => ct.tag.name),
    campaign: attributions.get(c.id) ?? null,
    coliblyExecutive: coliblyExecutives.get(c.id) ?? "",
  }));
}

export async function buildContactRows(
  accountIds: string[],
  filters: ContactsFilters,
  page?: ExportPage
): Promise<ContactExportRow[]> {
  const createdAt = dateRange(filters.dateFrom, filters.dateTo);

  const contacts = await prisma.contact.findMany({
    where: {
      accountId: { in: accountIds },
      ...(filters.leadStatuses?.length ? { leadStatus: { in: filters.leadStatuses } } : {}),
      ...(filters.tagIds?.length ? { tags: { some: { tagId: { in: filters.tagIds } } } } : {}),
      ...(createdAt ? { createdAt } : {}),
    },
    select: {
      id: true,
      name: true,
      realName: true,
      remoteJid: true,
      leadStatus: true,
      optedOutMarketing: true,
      createdAt: true,
      account: { select: { id: true, name: true, origen: true } },
      tags: { select: { tag: { select: { name: true } } } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    ...pageParams(page),
  });

  return contacts.map((c) => ({
    id: c.id,
    name: c.name,
    realName: c.realName,
    remoteJid: c.remoteJid,
    leadStatus: c.leadStatus,
    optedOutMarketing: c.optedOutMarketing,
    createdAt: c.createdAt.toISOString(),
    account: c.account,
    tags: c.tags.map((t) => t.tag.name),
  }));
}
