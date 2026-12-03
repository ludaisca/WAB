import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { botQueue, mediaDownloadQueue } from "@/lib/queue";
import { autoAssignChat } from "@/lib/whatsapp/auto-assign";
import { applyAutoOriginTag } from "@/lib/whatsapp/auto-tag";
import { shouldUpdateName } from "@/lib/whatsapp/contact-name";
import { getRedisClient } from "@/lib/redis";

// Ventana de debounce: si el lead manda varios mensajes seguidos muy rápido,
// se agrupan en UNA sola respuesta del bot en vez de disparar un job de IA por
// cada uno (que antes corrían en paralelo — concurrencia 3 en bot-messages —
// sin verse entre sí, produciendo respuestas contradictorias/duplicadas casi
// al mismo tiempo; detectado en la auditoría de conversaciones reales).
export const BOT_DEBOUNCE_MS = 6000;

export interface NormalizedInboundMessage {
  remoteJid: string;
  wamid: string | null;
  timestamp: Date;
  type: string;
  body: string;
  contactName: string;
  isGroup: boolean;
  // Meta Cloud media id (resolved later to a downloadable URL).
  mediaId?: string | null;
  // If the caller already produced local bytes, the relative path under
  // MEDIA_ROOT is passed here so we skip the async download queue.
  localMediaPath?: string | null;
  mimeType?: string | null;
  filename?: string | null;
  caption?: string | null;
  bytesSize?: number | null;
}

export interface IngestResult {
  messageId: string;
  chatId: string;
}

// Single entry point for inbound messages (hoy solo el webhook de Meta Cloud)
// — concentra CRM (Contact upsert), chat threading, notificaciones y disparo
// de bots para que cualquier canal futuro se comporte idéntico.
export async function ingestInboundMessage(
  accountId: string,
  msg: NormalizedInboundMessage
): Promise<IngestResult | null> {
  if (msg.wamid) {
    const existing = await prisma.wAMessage.findFirst({
      where: { wamid: msg.wamid },
      select: { id: true },
    });
    if (existing) return null;
  }

  // Contacto, chat, contador y mensaje se confirman juntos. Si una entrega
  // concurrente gana el wamid, el rollback también revierte unreadCount.
  const ingested = await prisma.$transaction(async (tx) => {
    const [existingContact, existingChat] = await Promise.all([
      tx.contact.findUnique({
        where: { accountId_remoteJid: { accountId, remoteJid: msg.remoteJid } },
        select: { name: true, blockedAt: true },
      }),
      tx.wAChat.findUnique({
        where: { accountId_remoteJid: { accountId, remoteJid: msg.remoteJid } },
        select: { name: true },
      }),
    ]);

    const contactNameShouldUpdate = shouldUpdateName(msg.contactName, existingContact?.name, msg.remoteJid);
    const chatNameShouldUpdate = shouldUpdateName(msg.contactName, existingChat?.name, msg.remoteJid);

    const contactRecord = await tx.contact.upsert({
      where: { accountId_remoteJid: { accountId, remoteJid: msg.remoteJid } },
      create: { accountId, remoteJid: msg.remoteJid, name: msg.contactName },
      update: contactNameShouldUpdate ? { name: msg.contactName } : {},
    });

    const chat = await tx.wAChat.upsert({
      where: { accountId_remoteJid: { accountId, remoteJid: msg.remoteJid } },
      create: {
        accountId,
        remoteJid: msg.remoteJid,
        name: msg.contactName,
        isGroup: msg.isGroup,
        lastMessage: msg.body.slice(0, 500),
        lastMessageAt: msg.timestamp,
        unreadCount: 1,
        contactId: contactRecord.id,
      },
      update: {
        ...(chatNameShouldUpdate ? { name: msg.contactName } : {}),
        isGroup: msg.isGroup,
        lastMessage: msg.body.slice(0, 500),
        lastMessageAt: msg.timestamp,
        unreadCount: { increment: 1 },
        contactId: contactRecord.id,
      },
    });

    const createdMessage = await tx.wAMessage.create({
        data: {
          wamid: msg.wamid,
          chatId: chat.id,
          direction: "INBOUND",
          messageType: msg.type,
          body: msg.body,
          caption: msg.caption ?? null,
          mediaId: msg.mediaId ?? null,
          mediaUrl: msg.localMediaPath ?? null,
          mimeType: msg.mimeType ?? null,
          filename: msg.filename ?? null,
          bytesSize: msg.bytesSize ?? null,
          timestamp: msg.timestamp,
        },
      });
    return { contactRecord, chat, createdMessage };
  }).catch(async (err) => {
    if (msg.wamid && err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const duplicate = await prisma.wAMessage.findFirst({
        where: { wamid: msg.wamid, chat: { accountId, remoteJid: msg.remoteJid } },
        select: { id: true },
      });
      if (duplicate) return null;
    }
    throw err;
  });
  if (!ingested) return null;
  const { contactRecord, chat, createdMessage } = ingested;

  // Media entrante de Meta llega solo como mediaId — los bytes se descargan async.
  if (msg.mediaId && !msg.localMediaPath && msg.type !== "text") {
    await mediaDownloadQueue
      .add("download-media", {
        messageId: createdMessage.id,
        accountId,
        mediaId: msg.mediaId,
      })
      .catch((err) => {
        console.error("[ingest] media-download enqueue failed:", err);
      });
  }

  // Etiqueta de origen (opt-in por cuenta). Antes de la notificación/bot para
  // que la exportación por etiqueta ya lo vea en su siguiente sync; nunca lanza.
  await applyAutoOriginTag(accountId, chat.id);

  let assignedToId = chat.assignedToId;
  if (!assignedToId) {
    assignedToId = await autoAssignChat(accountId, chat.id);
  }

  if (assignedToId) {
    await prisma.notification.create({
      data: {
        userId: assignedToId,
        type: "CHAT_MESSAGE",
        title: msg.contactName,
        body: msg.body.slice(0, 200),
        link: `/whatsapp/chat/${accountId}/${chat.id}`,
      },
    });
  }

  await prisma.wAAccount.update({
    where: { id: accountId },
    data: { lastActivity: new Date() },
  });

  // Lista negra ("solo automatización"): el mensaje ya quedó guardado y
  // notificado arriba (el humano puede verlo y responder), pero el bot no
  // responde a contactos bloqueados.
  if (contactRecord.blockedAt) {
    return { messageId: createdMessage.id, chatId: chat.id };
  }

  const activeBots = await prisma.wABot.findMany({
    where: { accounts: { some: { waAccountId: accountId } }, isActive: true, status: "ACTIVE" },
    select: { id: true },
  });

  const redis = getRedisClient();
  for (const bot of activeBots) {
    // Lock de debounce por (bot, chat): el primer mensaje de una ráfaga la
    // adquiere y encola el job con delay; cualquier mensaje que llegue dentro
    // de la ventana encuentra el lock ya tomado y no encola nada — el job ya
    // programado relee TODO lo pendiente (no solo el mensaje que lo originó)
    // cuando finalmente dispara, así que ese mensaje igual queda cubierto.
    const lockKey = `bot-debounce-lock:${bot.id}:${chat.id}`;
    const acquired = await redis.set(lockKey, "1", "PX", BOT_DEBOUNCE_MS, "NX");
    if (!acquired) continue;

    await botQueue.add(
      "process-message",
      { botId: bot.id, accountId, waChatId: chat.id },
      { delay: BOT_DEBOUNCE_MS }
    );
  }

  return { messageId: createdMessage.id, chatId: chat.id };
}
