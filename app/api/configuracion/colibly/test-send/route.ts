import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto";
import { rateLimit } from "@/lib/rate-limit";
import {
  balancedDestination,
  buildLeadData,
  destinationFor,
  executiveFor,
  LEAD_INCLUDE,
  loadRoutes,
  renderMessageText,
  scopeAccountIds,
  sendConfiguredMessage,
  usesRoutes,
} from "@/lib/colibly/push";
import { fetchChatAttributions } from "@/lib/whatsapp/chat-attribution";
import { detectedTextOf, isQrChannel, toColiblyPhone } from "@/lib/colibly/shared";
import { coliblyErrorResponse, requireAdmin } from "@/lib/colibly/admin";

// Manda el mensaje configurado con los datos del lead calificado más reciente:
// - número con plantillas: la plantilla a un teléfono de prueba (`phone`);
// - número por QR: el texto a una conversación existente (`conversationId`,
//   por defecto la configurada).
// Con reglas de reparto, `routeId` prueba el grupo y el turno de esa regla
// ("fallback" = "todo lo demás") con un lead que de verdad caería ahí.
// No crea registro de envío ni nota, y no marca a ese lead como enviado.
async function handlePOST(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const { allowed } = await rateLimit(`colibly-test-send:${gate.userId}`, 10, 3600);
    if (!allowed) return NextResponse.json({ error: "Demasiadas pruebas, espera un rato" }, { status: 429 });

    const body = (await req.json().catch(() => ({}))) as { integrationId?: string; phone?: string; conversationId?: string; routeId?: string };

    const integration = await prisma.coliblyIntegration.findFirst({ where: { id: String(body.integrationId ?? ""), userId: gate.userId } });
    if (!integration) return NextResponse.json({ error: "Envío no encontrado" }, { status: 404 });
    if (!integration.apiKey) return NextResponse.json({ error: "Guarda primero la llave de API" }, { status: 400 });
    const qr = isQrChannel(integration.channelKind);
    if (!integration.channelId) return NextResponse.json({ error: "Guarda primero el número de Colibly" }, { status: 400 });
    if (qr ? !integration.messageText?.trim() : !integration.templateName) {
      return NextResponse.json({ error: qr ? "Guarda primero el texto del mensaje" : "Guarda primero la plantilla" }, { status: 400 });
    }
    const override: { phone?: string; conversationId?: string } = {};
    if (qr) {
      const conversationId = body.conversationId?.trim() || integration.conversationId;
      if (!conversationId && integration.fallbackMode !== "balance") {
        return NextResponse.json({ error: "Elige el grupo o chat de prueba" }, { status: 400 });
      }
      if (conversationId) override.conversationId = conversationId;
    } else {
      const digits = (body.phone ?? "").replace(/\D/g, "");
      if (digits.length < 10) return NextResponse.json({ error: "Captura un número de 10 dígitos" }, { status: 400 });
      override.phone = toColiblyPhone(digits);
    }

    const accountIds = await scopeAccountIds(integration);
    const samples = await prisma.wALeadScore.findMany({
      where: {
        label: { in: integration.labels.length ? integration.labels : ["oportunidad", "prioridad_alta"] },
        chat: { accountId: { in: accountIds }, isGroup: false },
      },
      orderBy: { updatedAt: "desc" },
      take: 300,
      include: LEAD_INCLUDE,
    });
    if (samples.length === 0) return NextResponse.json({ error: "No hay ningún lead calificado en las cuentas de este envío para tomar datos de ejemplo" }, { status: 400 });

    const routes = usesRoutes(integration) ? await loadRoutes(integration.id) : [];
    // Con reglas, el botón general prueba "todo lo demás" (grupo y turno del envío).
    // Si "todo lo demás" no se manda, prueba la primera regla.
    if (!body.routeId && routes.length) body.routeId = integration.fallbackMode === "skip" ? routes[0].id : "fallback";
    const targetRoute = body.routeId && body.routeId !== "fallback" ? routes.find((r) => r.id === body.routeId) : null;
    if (body.routeId && body.routeId !== "fallback" && !targetRoute) {
      return NextResponse.json({ error: "Guarda primero la regla para probarla" }, { status: 400 });
    }
    const attributions = await fetchChatAttributions(samples.map((s) => s.chatId));
    const withDest = samples.map((s) => {
      const campaignName = attributions.get(s.chatId)?.name ?? "";
      return { s, campaignName, dest: destinationFor(integration, routes, { campaignName, accountId: s.chat.accountId, detected: detectedTextOf(s.details) }) };
    });
    // Un lead reciente que caiga en el destino que se prueba; si no hay, el más reciente.
    const wanted = body.routeId ? (targetRoute?.id ?? null) : undefined;
    const pick = (wanted === undefined ? null : withDest.find((x) => (x.dest.route?.id ?? null) === wanted)) ?? withDest[0];
    const dest = body.routeId
      ? targetRoute
        ? { route: targetRoute, conversationId: targetRoute.conversationId, conversationName: targetRoute.conversationName }
        : integration.fallbackMode === "balance" && routes.length
          ? await balancedDestination(integration, routes)
          : { route: null, conversationId: integration.conversationId, conversationName: integration.conversationName }
      : pick.dest;
    if (qr && body.routeId && dest.conversationId) override.conversationId = dest.conversationId;

    // El ejecutivo que sigue en turno en ese destino, sin avanzar el turno.
    const lead = { ...buildLeadData(pick.s), campaignName: pick.campaignName, executive: await executiveFor(integration, dest, true) };
    const messageId = await sendConfiguredMessage(decrypt(integration.apiKey), integration, lead, undefined, override);

    return NextResponse.json({
      ok: true,
      messageId,
      sampleLead: lead.leadName || lead.phone,
      sampleCampaign: lead.campaignName || null,
      matched: wanted === undefined || (pick.dest.route?.id ?? null) === wanted,
      executive: lead.executive?.name || lead.executive?.phone || null,
      ...(qr ? { text: await renderMessageText(integration.messageText ?? "", lead) } : {}),
    });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

export const POST = withMaintenanceGuard(handlePOST);
