import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { phoneFromJid } from "@/lib/whatsapp/contact-name";
import { coliblyErrorResponse, requireAdmin } from "@/lib/colibly/admin";

const PAGE_SIZE = 25;

async function handleGET(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const url = new URL(req.url);
    const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
    const status = url.searchParams.get("status");

    const integration = await prisma.coliblyIntegration.findFirst({
      where: { id: url.searchParams.get("integrationId") ?? "", userId: gate.userId },
      select: { id: true },
    });
    if (!integration) return NextResponse.json({ items: [], total: 0, page, pageSize: PAGE_SIZE });

    const where = {
      integrationId: integration.id,
      ...(status && ["SENT", "FAILED", "PENDING", "SKIPPED"].includes(status) ? { status } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.coliblyLeadPush.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        include: {
          chat: {
            select: {
              id: true,
              accountId: true,
              name: true,
              remoteJid: true,
              account: { select: { name: true } },
              contact: { select: { name: true, realName: true } },
            },
          },
        },
      }),
      prisma.coliblyLeadPush.count({ where }),
    ]);

    return NextResponse.json({
      items: rows.map((r) => ({
        id: r.id,
        chatId: r.chatId,
        accountId: r.chat.accountId,
        leadName: r.chat.contact?.realName || r.chat.contact?.name || r.chat.name || phoneFromJid(r.chat.remoteJid),
        accountName: r.chat.account.name,
        phone: r.phone,
        label: r.label,
        score: r.score,
        status: r.status,
        attempts: r.attempts,
        retryable: r.retryable,
        error: r.error,
        messageSent: Boolean(r.coliblyMessageId),
        executiveName: r.executiveName || r.executivePhone,
        destination: r.routeName ?? (r.conversationName ? "Todo lo demás" : null),
        conversationName: r.conversationName,
        campaignName: r.campaignName,
        createdAt: r.createdAt.toISOString(),
        sentAt: r.sentAt?.toISOString() ?? null,
      })),
      total,
      page,
      pageSize: PAGE_SIZE,
    });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

export const GET = withMaintenanceGuard(handleGET);
