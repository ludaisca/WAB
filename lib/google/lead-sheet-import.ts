import { prisma } from "@/lib/prisma";
import { getGoogleSheetsClientForUser } from "@/lib/google/sheets-client";
import { readSheetValues } from "@/lib/google/sheets-read";
import { getTemplateVariables, renderTemplateText } from "@/lib/whatsapp/template-variables";
import { sendTemplateMessage } from "@/lib/whatsapp/send-template";
import { isImageMime, isVideoMime } from "@/lib/whatsapp/media-store";
import { getOrSaveHeaderMedia } from "@/lib/whatsapp/header-media-cache";
import { shouldUpdateName } from "@/lib/whatsapp/contact-name";
import { autoAssignChat } from "@/lib/whatsapp/auto-assign";
import { applyAutoOriginTag } from "@/lib/whatsapp/auto-tag";
import { isExpiredMediaError, refreshHeaderMediaFromLocalCopy, HEADER_MEDIA_EXPIRED_MESSAGE } from "@/lib/google/lead-sheet-header";
import { parseLeadDate } from "@/lib/google/parse-lead-date";
import type { LeadSheetSource, WAAccount, WATemplate } from "@prisma/client";

// Tope por corrida del tick automático — evita que una ráfaga de filas nuevas (o una
// hoja recién conectada con muchas filas) sature la API de Meta o bloquee el worker
// (concurrency:1) por demasiado tiempo. El resto se recoge en el siguiente tick (5 min).
const MAX_ROWS_PER_TICK = 30;
// Tope más alto para "Importar leads existentes" — es una acción manual explícita,
// no un tick recurrente, así que se tolera una corrida más larga.
const MAX_ROWS_BACKFILL = 500;

export type SourceWithRelations = LeadSheetSource & { waAccount: WAAccount; waTemplate: WATemplate };

export interface ImportResult {
  imported: number;
  failed: number;
  skipped: number;
}

interface ImportOptions {
  // Reprocesa filas marcadas "seeded" (vistas al conectar la fuente, sin enviar) —
  // usado por el botón "Importar leads existentes".
  includeExisting?: boolean;
  // Reintenta las filas que quedaron "failed" (el importador normal nunca las
  // vuelve a tocar porque ya existen en LeadSheetImportedRow) — botón "Reintentar fallidos".
  retryFailed?: boolean;
  limit?: number;
  // Solo marca las filas actuales como "seeded" sin enviar nada — usado al crear
  // una fuente, para que el primer tick automático solo dispare con leads nuevos.
  seedOnly?: boolean;
  // Filtra el histórico por la fecha de registro del lead (columna `dateColumn`),
  // ambos límites inclusivos — usado por "Importar por fecha". Requiere que la
  // fila tenga una fecha que parseLeadDate haya podido interpretar sin ambigüedad;
  // filas sin fecha resuelta (columna vacía o formato ambiguo) quedan fuera del
  // filtro en vez de arriesgarse a incluir/excluir con una lectura incorrecta.
  dateFrom?: Date | null;
  dateTo?: Date | null;
}

function mediaMessageTypeFromMime(mimeType: string): string {
  if (isImageMime(mimeType)) return "image";
  if (isVideoMime(mimeType)) return "video";
  return "document";
}

function normalizePhone(raw: string): string {
  return raw.replace(/\D/g, "");
}

function findColumnIndex(header: string[], columnName: string): number {
  const target = columnName.trim().toLowerCase();
  return header.findIndex((h) => h.trim().toLowerCase() === target);
}

export async function importNewLeadsForSource(
  source: SourceWithRelations,
  opts: ImportOptions = {}
): Promise<ImportResult> {
  // Revalida el status de la plantilla en cada corrida — pudo estar APPROVED al
  // conectar la fuente y ser rechazada/pausada por Meta después. Sin este check
  // el tick de cada 5 min (lead-sheet-worker.ts) reintentaría indefinidamente,
  // fallando envío por envío, sin que el usuario supiera el motivo real hasta
  // leer el error de Meta en cada fila.
  if (source.waTemplate.status !== "APPROVED") {
    const message = "La plantilla ya no está aprobada — sincroniza plantillas y actualiza la fuente antes de continuar";
    await prisma.leadSheetSource.update({
      where: { id: source.id },
      data: { lastRunAt: new Date(), lastError: message },
    });
    return { imported: 0, failed: 0, skipped: 0 };
  }

  const sheets = await getGoogleSheetsClientForUser(source.userId);
  if (!sheets) {
    throw new Error("La cuenta de Google no está conectada o fue deshabilitada");
  }

  const rows = await readSheetValues(sheets, source.spreadsheetId, source.sheetName);
  if (rows.length < 2) {
    await prisma.leadSheetSource.update({ where: { id: source.id }, data: { lastRunAt: new Date() } });
    return { imported: 0, failed: 0, skipped: 0 };
  }

  const header = rows[0];
  const dataRows = rows.slice(1);

  const phoneIdx = findColumnIndex(header, source.phoneColumn);
  if (phoneIdx === -1) {
    throw new Error(`No se encontró la columna de teléfono "${source.phoneColumn}" en la hoja`);
  }
  const nameIdx = source.nameColumn ? findColumnIndex(header, source.nameColumn) : -1;
  const dateIdx = source.dateColumn ? findColumnIndex(header, source.dateColumn) : -1;
  const bodyColumnNames = (source.bodyColumns as unknown as string[]) ?? [];
  const bodyIdxs = bodyColumnNames.map((c) => findColumnIndex(header, c));

  // Solo las dos columnas que usa el dedupe: una fuente con decenas de miles
  // de filas importadas cargaba la fila completa (12 campos) cada 5 minutos.
  const existingRows = await prisma.leadSheetImportedRow.findMany({
    where: { sourceId: source.id },
    select: { phoneNumber: true, status: true },
  });
  const existingByPhone = new Map(existingRows.map((r) => [r.phoneNumber, r]));

  if (opts.seedOnly) {
    let seeded = 0;
    for (const row of dataRows) {
      const phone = normalizePhone(row[phoneIdx] ?? "");
      if (!phone || existingByPhone.has(phone)) continue;
      const seedContactName = nameIdx !== -1 ? row[nameIdx] || null : null;
      const seedDate = parseLeadDate(dateIdx !== -1 ? row[dateIdx] : null);
      await prisma.leadSheetImportedRow.create({
        data: {
          sourceId: source.id,
          phoneNumber: phone,
          contactName: seedContactName,
          status: "seeded",
          leadDateRaw: seedDate.raw,
          leadDate: seedDate.date,
        },
      });
      existingByPhone.set(phone, { phoneNumber: phone, status: "seeded" });
      seeded++;
    }
    await prisma.leadSheetSource.update({ where: { id: source.id }, data: { lastRunAt: new Date() } });
    return { imported: 0, failed: 0, skipped: seeded };
  }

  const candidates: { row: string[]; phone: string }[] = [];
  for (const row of dataRows) {
    const phone = normalizePhone(row[phoneIdx] ?? "");
    if (!phone) continue;
    const existing = existingByPhone.get(phone);
    const isCandidate =
      !existing ||
      (opts.includeExisting && existing.status === "seeded") ||
      (opts.retryFailed && existing.status === "failed");
    if (!isCandidate) continue;
    if (opts.dateFrom || opts.dateTo) {
      const { date } = parseLeadDate(dateIdx !== -1 ? row[dateIdx] : null);
      if (!date) continue;
      if (opts.dateFrom && date < opts.dateFrom) continue;
      if (opts.dateTo && date > opts.dateTo) continue;
    }
    candidates.push({ row, phone });
  }

  const limit = opts.limit ?? MAX_ROWS_PER_TICK;
  const toProcess = candidates.slice(0, limit);

  const result: ImportResult = { imported: 0, failed: 0, skipped: 0 };
  if (toProcess.length === 0) {
    await prisma.leadSheetSource.update({
      where: { id: source.id },
      data: { lastRunAt: new Date(), lastImportedCount: 0, lastError: null },
    });
    return result;
  }

  const templateVars = getTemplateVariables(source.waTemplate.components);
  // `let`: si Meta reporta el media id caducado se re-sube y se reemplaza a mitad de corrida.
  let headerParam = source.headerParam;
  let headerRefreshTried = false;
  const templateName = source.waTemplate.name;
  const language = source.waTemplate.language;

  // Header media (si aplica) se descarga una sola vez para toda la corrida, igual
  // que campaign-worker.ts — no por cada lead. No es fatal si falla: el envío sigue,
  // solo no se ve el thumbnail del header en el CRM.
  let headerMedia: { relativePath: string; mimeType: string; bytesSize: number } | null = null;
  if (source.headerParam && templateVars.header.format && templateVars.header.format !== "TEXT") {
    try {
      headerMedia = await getOrSaveHeaderMedia(source.waAccountId, source.headerParam, source.waAccount.accessToken!);
    } catch {
      headerMedia = null;
    }
  }

  // Rotación round-robin de una variable del body: reparte los leads entre
  // ejecutivos 1 a 1. El cursor arranca donde lo dejó la corrida anterior (vive
  // en la fuente) para que la rotación no se reinicie en cada tick de 5 min.
  const rotatingValues = (source.rotatingValues as unknown as string[] | null)?.filter(Boolean) ?? [];
  const rotatingIdx = rotatingValues.length > 0 ? source.rotatingParamIndex : null;
  let cursor = source.rotationCursor;

  // "Facebook Ads:" — mismo nombre que el ítem de nav/página de esta feature
  // (antes decía "Lead Ads:", desalineado desde que /whatsapp/campanas/automatizacion
  // se renombró a "Facebook Ads"). Los 6 tags ya creados con el prefijo viejo
  // (~457 contactos/chats reales) no se tocan aquí — es un rename de datos de
  // producción, se hace aparte si el usuario lo confirma.
  const leadAdsTag = await prisma.tag.upsert({
    where: { name: `Facebook Ads: ${source.name}` },
    create: { name: `Facebook Ads: ${source.name}` },
    update: {},
  });

  for (const { row, phone } of toProcess) {
    // El valor rotado se calcula por lead, pero el cursor solo avanza cuando el
    // envío sale bien: si a un ejecutivo le falla un lead no pierde su turno.
    const rotatedValue =
      rotatingIdx !== null ? rotatingValues[cursor % rotatingValues.length] : null;
    // Se recorre por la cantidad de variables que pide la plantilla (no por la de
    // columnas guardadas), para no quedarse corto si la config no cubre todas.
    const paramCount = Math.max(templateVars.bodyParamCount, bodyIdxs.length);
    const bodyParams = Array.from({ length: paramCount }, (_, i) => {
      if (i === rotatingIdx && rotatedValue !== null) return rotatedValue;
      const idx = bodyIdxs[i] ?? -1;
      return idx === -1 ? "" : row[idx] ?? "";
    });
    const contactName = nameIdx !== -1 ? row[nameIdx] || phone : phone;
    const leadDate = parseLeadDate(dateIdx !== -1 ? row[dateIdx] : null);
    const leadDateFields = { leadDateRaw: leadDate.raw, leadDate: leadDate.date };

    const contact = await prisma.contact.findUnique({
      where: { accountId_remoteJid: { accountId: source.waAccountId, remoteJid: phone } },
    });
    if (contact?.optedOutMarketing || contact?.blockedAt) {
      const errorMessage = contact?.optedOutMarketing
        ? "El contacto optó por no recibir mensajes de marketing"
        : "El contacto está bloqueado";
      await prisma.leadSheetImportedRow.upsert({
        where: { sourceId_phoneNumber: { sourceId: source.id, phoneNumber: phone } },
        create: {
          sourceId: source.id,
          phoneNumber: phone,
          contactName,
          status: "skipped",
          errorMessage,
          ...leadDateFields,
        },
        update: { contactName, status: "skipped", errorMessage, ...leadDateFields },
      });
      result.skipped++;
      continue;
    }

    try {
      const send = () =>
        sendTemplateMessage(source.waAccount, {
          to: phone,
          templateName,
          language,
          bodyParams,
          bodyParamNames: templateVars.bodyParamNames,
          headerFormat: templateVars.header.format,
          headerParam,
          buttonIndex: templateVars.buttonUrl?.index ?? null,
          buttonParam: source.buttonParam,
        });
      let sent: Awaited<ReturnType<typeof send>>;
      try {
        sent = await send();
      } catch (sendErr) {
        const msg = sendErr instanceof Error ? sendErr.message : "";
        const isMediaHeader = !!templateVars.header.format && templateVars.header.format !== "TEXT";
        if (!isMediaHeader || !isExpiredMediaError(msg)) throw sendErr;
        // El media id de la cabecera caducó en Meta (~30 días). Se intenta una sola vez
        // por corrida volver a subir la copia local; sin copia, falla con un motivo claro.
        if (headerRefreshTried) throw new Error(HEADER_MEDIA_EXPIRED_MESSAGE);
        headerRefreshTried = true;
        const fresh = await refreshHeaderMediaFromLocalCopy(source, source.waAccount);
        if (!fresh) throw new Error(HEADER_MEDIA_EXPIRED_MESSAGE);
        headerParam = fresh;
        sent = await send();
      }
      const { wamid, waId } = sent;

      // wa_id canónico de Meta, no el número tal cual vino de la hoja — evita
      // crear un chat "gemelo" del que recibirá la respuesta real del lead
      // (ver el comentario en sendTemplateMessage). Fallback a `phone` solo si
      // Meta excepcionalmente no lo devuelve.
      const remoteJid = waId ?? phone;

      const sentAt = new Date();
      const messageBody =
        renderTemplateText(source.waTemplate.components, { bodyParams, headerParam }) ||
        `Plantilla: ${templateName}`;

      const contactNameShouldUpdate = shouldUpdateName(contactName, contact?.name, phone);

      const upsertedContact = await prisma.contact.upsert({
        where: { accountId_remoteJid: { accountId: source.waAccountId, remoteJid } },
        create: { accountId: source.waAccountId, remoteJid, name: contactName },
        update: contactNameShouldUpdate ? { name: contactName } : {},
      });

      const existingChat = await prisma.wAChat.findUnique({
        where: { accountId_remoteJid: { accountId: source.waAccountId, remoteJid } },
        select: { name: true, assignedToId: true },
      });
      const chatNameShouldUpdate = shouldUpdateName(contactName, existingChat?.name, phone);

      const chat = await prisma.wAChat.upsert({
        where: { accountId_remoteJid: { accountId: source.waAccountId, remoteJid } },
        create: {
          accountId: source.waAccountId,
          remoteJid,
          name: contactName,
          contactId: upsertedContact.id,
          lastMessage: messageBody.slice(0, 500),
          lastMessageAt: sentAt,
        },
        update: {
          ...(chatNameShouldUpdate ? { name: contactName } : {}),
          lastMessage: messageBody.slice(0, 500),
          lastMessageAt: sentAt,
        },
      });

      await prisma.wAMessage.create({
        data: {
          wamid: wamid ?? null,
          chatId: chat.id,
          direction: "OUTBOUND",
          messageType: headerMedia ? mediaMessageTypeFromMime(headerMedia.mimeType) : "template",
          body: messageBody,
          mediaId: headerMedia ? headerParam : null,
          mediaUrl: headerMedia ? headerMedia.relativePath : null,
          mimeType: headerMedia ? headerMedia.mimeType : null,
          bytesSize: headerMedia ? headerMedia.bytesSize : null,
          status: "sent",
          timestamp: sentAt,
          leadSheetSourceId: source.id,
        },
      });

      // El "ejecutivo rotado" del renglón de la hoja es solo texto insertado
      // en el mensaje (personalización) — no toca la asignación real del
      // chat. Sin esto, un lead importado por Sheets nunca pasaba por
      // autoAssignChat() (a diferencia de uno que llega por webhook), así
      // que quedaba sin asignar aunque la cuenta tuviera autoAssignEnabled.
      if (!existingChat?.assignedToId) {
        await autoAssignChat(source.waAccountId, chat.id);
      }

      // El lead llenó un formulario de Lead Ads: cuenta como coincidencia de
      // la regla de etiquetado por origen (si la cuenta la tiene activa).
      await applyAutoOriginTag(source.waAccountId, chat.id);

      await prisma.contactTag.upsert({
        where: { contactId_tagId: { contactId: upsertedContact.id, tagId: leadAdsTag.id } },
        create: { contactId: upsertedContact.id, tagId: leadAdsTag.id },
        update: {},
      });
      await prisma.chatTag.upsert({
        where: { chatId_tagId: { chatId: chat.id, tagId: leadAdsTag.id } },
        create: { chatId: chat.id, tagId: leadAdsTag.id },
        update: {},
      });

      await prisma.leadSheetImportedRow.upsert({
        where: { sourceId_phoneNumber: { sourceId: source.id, phoneNumber: phone } },
        create: { sourceId: source.id, phoneNumber: phone, contactName, status: "sent", wamid: wamid ?? null, rotatedValue, ...leadDateFields },
        update: { contactName, status: "sent", wamid: wamid ?? null, errorMessage: null, rotatedValue, ...leadDateFields },
      });
      result.imported++;
      // El turno solo se consume con un envío exitoso.
      if (rotatingIdx !== null) cursor++;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Error desconocido";
      await prisma.leadSheetImportedRow.upsert({
        where: { sourceId_phoneNumber: { sourceId: source.id, phoneNumber: phone } },
        create: { sourceId: source.id, phoneNumber: phone, contactName, status: "failed", errorMessage, ...leadDateFields },
        update: { contactName, status: "failed", errorMessage, ...leadDateFields },
      });
      result.failed++;
    }

    await new Promise((r) => setTimeout(r, 100));
  }

  await prisma.leadSheetSource.update({
    where: { id: source.id },
    data: {
      lastRunAt: new Date(),
      lastImportedCount: result.imported,
      lastError: result.failed > 0 ? `${result.failed} de ${toProcess.length} fallaron en la última corrida` : null,
      // Se guarda acotado al tamaño de la lista para que el entero no crezca sin
      // límite; el siguiente tick retoma la rotación donde quedó.
      ...(rotatingIdx !== null ? { rotationCursor: cursor % rotatingValues.length } : {}),
    },
  });

  return result;
}

export const LEAD_SHEET_MAX_BACKFILL = MAX_ROWS_BACKFILL;
