import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto";
import { rateLimit } from "@/lib/rate-limit";
import { getUserAccountIds } from "@/lib/shared-accounts";
import { colibly } from "@/lib/colibly/client";
import { buildLeadData, buildTemplateValues, LEAD_INCLUDE } from "@/lib/colibly/push";
import { toColiblyPhone, type TemplateValues } from "@/lib/colibly/shared";
import { coliblyErrorResponse, requireAdmin } from "@/lib/colibly/admin";

// Manda la plantilla configurada a un número de prueba (el del admin), con los
// datos del lead calificado más reciente. No crea registro de envío ni nota,
// y no marca a ese lead como enviado.
async function handlePOST(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const { allowed } = await rateLimit(`colibly-test-send:${gate.userId}`, 10, 3600);
    if (!allowed) return NextResponse.json({ error: "Demasiadas pruebas, espera un rato" }, { status: 429 });

    const { phone } = (await req.json().catch(() => ({}))) as { phone?: string };
    const digits = (phone ?? "").replace(/\D/g, "");
    if (digits.length < 10) return NextResponse.json({ error: "Captura un número de 10 dígitos" }, { status: 400 });

    const integration = await prisma.coliblyIntegration.findUnique({ where: { userId: gate.userId } });
    if (!integration?.apiKey) return NextResponse.json({ error: "Guarda primero la llave de API" }, { status: 400 });
    if (!integration.channelId || !integration.templateName) {
      return NextResponse.json({ error: "Guarda primero el número y la plantilla" }, { status: 400 });
    }

    const accountIds = await getUserAccountIds(gate.userId);
    const sample = await prisma.wALeadScore.findFirst({
      where: {
        label: { in: integration.labels.length ? integration.labels : ["oportunidad", "prioridad_alta"] },
        chat: { accountId: { in: integration.accountIds.length ? integration.accountIds : accountIds } },
      },
      orderBy: { updatedAt: "desc" },
      include: LEAD_INCLUDE,
    });
    if (!sample) return NextResponse.json({ error: "No hay ningún lead calificado para tomar datos de ejemplo" }, { status: 400 });

    const lead = buildLeadData(sample);
    const values = await buildTemplateValues(integration.templateValues as TemplateValues | null, lead);
    const msg = await colibly.sendTemplate(decrypt(integration.apiKey), {
      channelId: integration.channelId,
      to: toColiblyPhone(digits),
      template: { name: integration.templateName, language: integration.templateLanguage || undefined, values },
    });

    return NextResponse.json({ ok: true, messageId: msg.id, status: msg.status, sampleLead: lead.leadName || lead.phone, values });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

export const POST = withMaintenanceGuard(handlePOST);
