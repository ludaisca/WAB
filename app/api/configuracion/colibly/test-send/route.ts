import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto";
import { rateLimit } from "@/lib/rate-limit";
import { buildLeadData, LEAD_INCLUDE, nextExecutive, renderMessageText, scopeAccountIds, sendConfiguredMessage } from "@/lib/colibly/push";
import { isQrChannel, toColiblyPhone } from "@/lib/colibly/shared";
import { coliblyErrorResponse, requireAdmin } from "@/lib/colibly/admin";

// Manda el mensaje configurado con los datos del lead calificado más reciente:
// - número con plantillas: la plantilla a un teléfono de prueba (`phone`);
// - número por QR: el texto a una conversación existente (`conversationId`,
//   por defecto la configurada).
// No crea registro de envío ni nota, y no marca a ese lead como enviado.
async function handlePOST(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const { allowed } = await rateLimit(`colibly-test-send:${gate.userId}`, 10, 3600);
    if (!allowed) return NextResponse.json({ error: "Demasiadas pruebas, espera un rato" }, { status: 429 });

    const body = (await req.json().catch(() => ({}))) as { integrationId?: string; phone?: string; conversationId?: string };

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
      if (!conversationId) return NextResponse.json({ error: "Elige el grupo o chat de prueba" }, { status: 400 });
      override.conversationId = conversationId;
    } else {
      const digits = (body.phone ?? "").replace(/\D/g, "");
      if (digits.length < 10) return NextResponse.json({ error: "Captura un número de 10 dígitos" }, { status: 400 });
      override.phone = toColiblyPhone(digits);
    }

    const accountIds = await scopeAccountIds(integration);
    const sample = await prisma.wALeadScore.findFirst({
      where: {
        label: { in: integration.labels.length ? integration.labels : ["oportunidad", "prioridad_alta"] },
        chat: { accountId: { in: accountIds } },
      },
      orderBy: { updatedAt: "desc" },
      include: LEAD_INCLUDE,
    });
    if (!sample) return NextResponse.json({ error: "No hay ningún lead calificado en las cuentas de este envío para tomar datos de ejemplo" }, { status: 400 });

    // El ejecutivo que sigue en turno, sin avanzar el turno.
    const lead = { ...buildLeadData(sample), executive: await nextExecutive(integration, true) };
    const messageId = await sendConfiguredMessage(decrypt(integration.apiKey), integration, lead, undefined, override);

    return NextResponse.json({
      ok: true,
      messageId,
      sampleLead: lead.leadName || lead.phone,
      executive: lead.executive?.name || lead.executive?.phone || null,
      ...(qr ? { text: await renderMessageText(integration.messageText ?? "", lead) } : {}),
    });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

export const POST = withMaintenanceGuard(handlePOST);
