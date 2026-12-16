import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { scopeAccountIds } from "@/lib/colibly/push";
import { MAX_ROUTES, detectedTextOf, matchRoute, parseRouteWords } from "@/lib/colibly/shared";
import { fetchChatAttributions } from "@/lib/whatsapp/chat-attribution";
import { coliblyErrorResponse, requireAdmin } from "@/lib/colibly/admin";

const PREVIEW_DAYS = 30;
const MAX_CHATS = 3000;
const TOP_CAMPAIGNS = 8;

const bodySchema = z.object({
  integrationId: z.string().max(64),
  routes: z
    .array(
      z.object({
        name: z.string().max(60),
        words: z.array(z.string().max(60)).max(60),
        firstWordOnly: z.boolean().optional(),
        detectedWords: z.array(z.string().max(60)).max(60).optional(),
        accountIds: z.array(z.string()).max(200),
      }),
    )
    .max(MAX_ROUTES),
});

// Simula el reparto con las reglas que están en pantalla (aún sin guardar)
// sobre los leads calificados de los últimos 30 días, ya enviados o no. Solo
// lectura: no manda nada ni toca el turno.
async function handlePOST(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });

    const integration = await prisma.coliblyIntegration.findFirst({ where: { id: parsed.data.integrationId, userId: gate.userId } });
    if (!integration) return NextResponse.json({ error: "Envío no encontrado" }, { status: 404 });

    const routes = parsed.data.routes.map((r, i) => ({
      id: String(i),
      name: r.name,
      words: parseRouteWords(r.words.join(" ")),
      firstWordOnly: r.firstWordOnly ?? false,
      detectedWords: parseRouteWords((r.detectedWords ?? []).join(" ")),
      accountIds: r.accountIds,
    }));
    const accountIds = await scopeAccountIds(integration);
    const scores = await prisma.wALeadScore.findMany({
      where: {
        label: { in: integration.labels },
        ...(integration.scorerIds.length ? { scorerId: { in: integration.scorerIds } } : {}),
        updatedAt: { gte: new Date(Date.now() - PREVIEW_DAYS * 86_400_000) },
        chat: { accountId: { in: accountIds }, isGroup: false },
      },
      orderBy: { updatedAt: "desc" },
      take: MAX_CHATS,
      select: { chatId: true, details: true, chat: { select: { accountId: true } } },
    });
    // Un chat puede tener varias calificaciones: cuenta la más reciente (vienen en orden).
    const chats = new Map<string, { accountId: string; detected: string }>();
    for (const s of scores) {
      if (!chats.has(s.chatId)) chats.set(s.chatId, { accountId: s.chat.accountId, detected: detectedTextOf(s.details) });
    }
    const attributions = await fetchChatAttributions([...chats.keys()]);

    // índice de regla (o -1 = "todo lo demás") → conteo y campañas
    const buckets = new Map<number, { count: number; campaigns: Map<string, number> }>();
    for (const [chatId, { accountId, detected }] of chats) {
      const campaignName = attributions.get(chatId)?.name ?? "";
      const route = matchRoute(routes, { campaignName, accountId, detected });
      const key = route ? Number(route.id) : -1;
      const b = buckets.get(key) ?? { count: 0, campaigns: new Map<string, number>() };
      b.count++;
      const label = campaignName || "(sin campaña)";
      b.campaigns.set(label, (b.campaigns.get(label) ?? 0) + 1);
      buckets.set(key, b);
    }

    const toItem = (key: number) => {
      const b = buckets.get(key);
      return {
        routeIndex: key,
        count: b?.count ?? 0,
        campaigns: [...(b?.campaigns ?? new Map<string, number>())]
          .sort((x, y) => y[1] - x[1])
          .slice(0, TOP_CAMPAIGNS)
          .map(([name, count]) => ({ name, count })),
        moreCampaigns: Math.max(0, (b?.campaigns.size ?? 0) - TOP_CAMPAIGNS),
      };
    };
    return NextResponse.json({
      days: PREVIEW_DAYS,
      total: chats.size,
      items: [...routes.map((_, i) => toItem(i)), toItem(-1)],
    });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

export const POST = withMaintenanceGuard(handlePOST);
