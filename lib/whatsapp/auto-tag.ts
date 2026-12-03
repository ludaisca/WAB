// Etiquetado automático por origen (WAAccount.autoTag*). Regla determinista,
// sin IA: el origen de un lead se lee del PRIMER mensaje que escribió (p. ej.
// el texto fijo que Meta manda en los anuncios con formulario: "¡Hola!
// Completé el formulario…") o de si el chat lo abrió una automatización de
// Lead Ads (WAMessage.leadSheetSourceId). Se evalúa sobre el primer mensaje
// entrante —no sobre el que acaba de llegar— para que el resultado sea el
// mismo en vivo, en el backfill y en entregas concurrentes.
//
// Una vez que el chat tiene la etiqueta de coincidencia o la por defecto, no
// se vuelve a tocar (ni aunque el admin cambie las frases después): quitar la
// etiqueta a mano es la forma de reclasificar un chat.

import { prisma } from "@/lib/prisma";

export interface AutoTagRule {
  enabled: boolean;
  phrases: string[];
  matchTagId: string | null;
  defaultTagId: string | null;
}

export function normalizeForMatch(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function matchesPhrases(text: string | null | undefined, phrases: string[]): boolean {
  if (!text) return false;
  const haystack = normalizeForMatch(text);
  return phrases.some((p) => {
    const needle = normalizeForMatch(p);
    return needle.length > 0 && haystack.includes(needle);
  });
}

function originTagIds(rule: AutoTagRule): string[] {
  return [rule.matchTagId, rule.defaultTagId].filter((t): t is string => !!t);
}

function isActive(rule: AutoTagRule): boolean {
  return rule.enabled && originTagIds(rule).length > 0;
}

async function loadRule(accountId: string): Promise<AutoTagRule | null> {
  const account = await prisma.wAAccount.findUnique({
    where: { id: accountId },
    select: { autoTagEnabled: true, autoTagPhrases: true, autoTagMatchTagId: true, autoTagDefaultTagId: true },
  });
  if (!account) return null;
  return {
    enabled: account.autoTagEnabled,
    phrases: account.autoTagPhrases,
    matchTagId: account.autoTagMatchTagId,
    defaultTagId: account.autoTagDefaultTagId,
  };
}

/**
 * Decide la etiqueta de origen de un chat. `null` = todavía no se puede
 * decidir (sin mensaje del lead ni automatización): en vivo se espera al
 * primer mensaje; el backfill usa `assumeDefaultWithoutInbound` para cerrar
 * esos casos con la etiqueta por defecto.
 */
function decide(
  rule: AutoTagRule,
  firstInboundText: string | null | undefined,
  hasInbound: boolean,
  fromLeadSource: boolean,
  assumeDefaultWithoutInbound: boolean
): string | null {
  if (fromLeadSource || matchesPhrases(firstInboundText, rule.phrases)) return rule.matchTagId;
  if (hasInbound || assumeDefaultWithoutInbound) return rule.defaultTagId;
  return null;
}

/**
 * Aplica la etiqueta de origen a un chat si la cuenta tiene la regla activa
 * y el chat aún no tiene ninguna de las dos. Pensado para el camino en vivo
 * (webhook, importación de Lead Ads): nunca lanza — es un extra de CRM, no
 * debe tumbar la ingesta de un mensaje.
 */
export async function applyAutoOriginTag(accountId: string, chatId: string): Promise<void> {
  try {
    const rule = await loadRule(accountId);
    if (!rule || !isActive(rule)) return;

    const tagIds = originTagIds(rule);
    const already = await prisma.chatTag.findFirst({
      where: { chatId, tagId: { in: tagIds } },
      select: { tagId: true },
    });
    if (already) return;

    const [firstInbound, leadSource] = await Promise.all([
      prisma.wAMessage.findFirst({
        where: { chatId, direction: "INBOUND" },
        orderBy: { timestamp: "asc" },
        select: { body: true, caption: true },
      }),
      prisma.wAMessage.findFirst({
        where: { chatId, leadSheetSourceId: { not: null } },
        select: { id: true },
      }),
    ]);

    const tagId = decide(
      rule,
      firstInbound ? [firstInbound.body, firstInbound.caption].filter(Boolean).join(" ") : null,
      !!firstInbound,
      !!leadSource,
      false
    );
    if (!tagId) return;

    await prisma.chatTag.createMany({ data: [{ chatId, tagId }], skipDuplicates: true });
  } catch (err) {
    console.error("[auto-tag] no se pudo etiquetar el chat", chatId, err);
  }
}

export interface BackfillResult {
  scanned: number;
  matched: number;
  defaulted: number;
}

const BACKFILL_BATCH = 1000;

/**
 * Etiqueta los chats existentes de la cuenta que aún no tienen etiqueta de
 * origen, con la misma regla que el camino en vivo. Los chats sin ningún
 * mensaje del lead (p. ej. solo recibieron una campaña) reciben la etiqueta
 * por defecto. Procesa por lotes con cursor para no cargar la cuenta entera.
 */
export async function backfillAutoOriginTags(accountId: string): Promise<BackfillResult> {
  const result: BackfillResult = { scanned: 0, matched: 0, defaulted: 0 };
  const rule = await loadRule(accountId);
  if (!rule || !isActive(rule)) return result;
  const tagIds = originTagIds(rule);

  let cursor: string | undefined;
  for (;;) {
    const chats = await prisma.wAChat.findMany({
      where: {
        accountId,
        chatTags: { none: { tagId: { in: tagIds } } },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: BACKFILL_BATCH,
    });
    if (chats.length === 0) break;
    cursor = chats[chats.length - 1].id;
    const ids = chats.map((c) => c.id);
    result.scanned += ids.length;

    // Primer mensaje entrante por chat: patrón "último/primero por grupo" de
    // Prisma (distinct + orderBy), igual que fetchChatAttributions.
    const [firstInbound, leadSource] = await Promise.all([
      prisma.wAMessage.findMany({
        where: { chatId: { in: ids }, direction: "INBOUND" },
        distinct: ["chatId"],
        orderBy: [{ chatId: "asc" }, { timestamp: "asc" }],
        select: { chatId: true, body: true, caption: true },
      }),
      prisma.wAMessage.findMany({
        where: { chatId: { in: ids }, leadSheetSourceId: { not: null } },
        distinct: ["chatId"],
        select: { chatId: true },
      }),
    ]);
    const firstByChat = new Map(firstInbound.map((m) => [m.chatId, [m.body, m.caption].filter(Boolean).join(" ")]));
    const fromLeadSource = new Set(leadSource.map((m) => m.chatId));

    const rows: { chatId: string; tagId: string }[] = [];
    for (const chatId of ids) {
      const tagId = decide(rule, firstByChat.get(chatId), firstByChat.has(chatId), fromLeadSource.has(chatId), true);
      if (!tagId) continue;
      rows.push({ chatId, tagId });
      if (tagId === rule.matchTagId) result.matched++;
      else result.defaulted++;
    }
    if (rows.length) await prisma.chatTag.createMany({ data: rows, skipDuplicates: true });
    if (chats.length < BACKFILL_BATCH) break;
  }
  return result;
}
