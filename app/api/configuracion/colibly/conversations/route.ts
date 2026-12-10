import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { rateLimit } from "@/lib/rate-limit";
import { colibly, conversationLabel, type ColiblyConversation } from "@/lib/colibly/client";
import { coliblyErrorResponse, requireAdmin, savedApiKey } from "@/lib/colibly/admin";

// Hasta 300 conversaciones por número, solo lectura, para elegir el grupo o
// chat al que un número por QR manda los avisos (por QR no se puede abrir
// una conversación nueva). Grupos primero.
const MAX_PAGES = 3;

async function handleGET(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const { allowed } = await rateLimit(`colibly-catalog:${gate.userId}`, 30, 600);
    if (!allowed) return NextResponse.json({ error: "Demasiadas consultas, espera unos minutos" }, { status: 429 });

    const channelId = new URL(req.url).searchParams.get("channelId")?.trim();
    if (!channelId) return NextResponse.json({ error: "Falta el número" }, { status: 400 });
    const apiKey = await savedApiKey(gate.userId);
    if (!apiKey) return NextResponse.json({ error: "Guarda primero la llave de API" }, { status: 400 });

    const all: ColiblyConversation[] = [];
    let cursor: string | undefined;
    let hasMore = false;
    for (let i = 0; i < MAX_PAGES; i++) {
      const page = await colibly.conversations(apiKey, { channelId, limit: 100, cursor });
      all.push(...page.data);
      hasMore = Boolean(page.nextCursor);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }

    const items = all
      .map((c) => ({ id: c.id, label: conversationLabel(c), isGroup: c.isGroup, lastMessageAt: c.lastMessageAt }))
      .sort((a, b) => Number(b.isGroup) - Number(a.isGroup));
    return NextResponse.json({ items, truncated: hasMore });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

export const GET = withMaintenanceGuard(handleGET);
