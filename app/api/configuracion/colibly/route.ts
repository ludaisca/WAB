import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { encrypt } from "@/lib/crypto";
import { getUserAccountIds } from "@/lib/shared-accounts";
import { colibly } from "@/lib/colibly/client";
import { configProblem } from "@/lib/colibly/push";
import { COLIBLY_LABELS, MAX_EXECUTIVES, MESSAGE_TEXT_MAX, VALUE_SOURCES } from "@/lib/colibly/shared";
import { MASK, coliblyErrorResponse, requireAdmin, serializeIntegration } from "@/lib/colibly/admin";

async function stats(integrationId: string | undefined) {
  if (!integrationId) return { SENT: 0, FAILED: 0, PENDING: 0 };
  const rows = await prisma.coliblyLeadPush.groupBy({
    by: ["status"],
    where: { integrationId },
    _count: { _all: true },
  });
  const out: Record<string, number> = { SENT: 0, FAILED: 0, PENDING: 0 };
  for (const r of rows) out[r.status] = r._count._all;
  return out;
}

async function handleGET() {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const integration = await prisma.coliblyIntegration.findUnique({ where: { userId: gate.userId } });
    return NextResponse.json({ integration: serializeIntegration(integration), stats: await stats(integration?.id) });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

const labelValues = COLIBLY_LABELS.map((l) => l.value) as [string, ...string[]];
const sourceValues = VALUE_SOURCES.map((s) => s.value) as [string, ...string[]];

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  apiKey: z.string().trim().max(200).optional(),
  channelId: z.string().max(64).nullable().optional(),
  channelName: z.string().max(200).nullable().optional(),
  channelKind: z.string().max(30).nullable().optional(),
  recipientMode: z.enum(["lead", "fixed", "conversation"]).optional(),
  fixedPhone: z.string().trim().max(30).nullable().optional(),
  conversationId: z.string().max(64).nullable().optional(),
  conversationName: z.string().max(200).nullable().optional(),
  messageText: z.string().max(MESSAGE_TEXT_MAX).nullable().optional(),
  executives: z
    .array(z.object({ name: z.string().trim().max(60), phone: z.string().trim().max(30) }))
    .max(MAX_EXECUTIVES)
    .optional(),
  templateName: z.string().max(512).nullable().optional(),
  templateLanguage: z.string().max(15).nullable().optional(),
  templateValues: z
    .record(z.string().max(60), z.object({ source: z.enum(sourceValues), text: z.string().max(1000).optional() }))
    .optional(),
  labels: z.array(z.enum(labelValues)).max(5).optional(),
  accountIds: z.array(z.string()).max(200).optional(),
  scorerIds: z.array(z.string()).max(200).optional(),
  includeExisting: z.boolean().optional(),
});

async function handlePATCH(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;

    const parsed = patchSchema.safeParse(await req.json());
    if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    const body = parsed.data;

    const current = await prisma.coliblyIntegration.findUnique({ where: { userId: gate.userId } });
    const data: Record<string, unknown> = {};

    for (const key of [
      "channelId", "channelName", "channelKind", "recipientMode", "conversationId", "conversationName",
      "messageText", "templateName", "templateLanguage", "templateValues", "labels", "includeExisting",
    ] as const) {
      if (body[key] !== undefined) data[key] = body[key];
    }
    if (body.fixedPhone !== undefined) {
      const digits = (body.fixedPhone ?? "").replace(/\D/g, "");
      if (digits && digits.length < 10) return NextResponse.json({ error: "El número fijo debe tener al menos 10 dígitos" }, { status: 400 });
      data.fixedPhone = digits || null;
    }

    if (body.executives !== undefined) {
      const list = body.executives
        .map((e) => ({ name: e.name, phone: e.phone.replace(/\D/g, "") }))
        .filter((e) => e.name || e.phone);
      const bad = list.find((e) => e.phone.length < 10);
      if (bad) return NextResponse.json({ error: `El número de ${bad.name || "un ejecutivo"} debe tener al menos 10 dígitos` }, { status: 400 });
      data.executives = list;
      // Si cambia la lista, el turno vuelve a empezar por el primero.
      if (JSON.stringify(list) !== JSON.stringify(current?.executives ?? [])) data.executiveCursor = 0;
    }

    if (body.accountIds !== undefined) {
      const own = new Set(await getUserAccountIds(gate.userId));
      if (body.accountIds.some((id) => !own.has(id))) return NextResponse.json({ error: "Cuenta inválida" }, { status: 400 });
      data.accountIds = body.accountIds;
    }
    if (body.scorerIds !== undefined) {
      const count = await prisma.wALeadScorerBot.count({ where: { id: { in: body.scorerIds }, userId: gate.userId } });
      if (count !== new Set(body.scorerIds).size) return NextResponse.json({ error: "Calificador inválido" }, { status: 400 });
      data.scorerIds = body.scorerIds;
    }

    // Llave nueva: se valida contra Colibly antes de guardarla (cifrada).
    if (body.apiKey !== undefined && body.apiKey !== MASK) {
      if (!body.apiKey) {
        data.apiKey = null;
        data.organizationName = null;
        data.enabled = false;
      } else {
        const me = await colibly.me(body.apiKey);
        if (me.access !== "full") {
          return NextResponse.json({ error: `La cuenta de Colibly está en modo ${me.access}: no puede enviar` }, { status: 400 });
        }
        data.apiKey = encrypt(body.apiKey);
        data.organizationName = me.organization.name;
      }
    }

    // Encender: fija desde cuándo cuentan las calificaciones (solo leads nuevos).
    if (body.enabled !== undefined && data.enabled === undefined) {
      if (body.enabled && !current?.enabled) data.activatedAt = new Date();
      data.enabled = body.enabled;
    }

    const saved = await prisma.coliblyIntegration.upsert({
      where: { userId: gate.userId },
      create: { userId: gate.userId, ...data },
      update: data,
    });

    if (saved.enabled) {
      const problem = configProblem(saved);
      if (problem) {
        const off = await prisma.coliblyIntegration.update({ where: { id: saved.id }, data: { enabled: false } });
        return NextResponse.json(
          { error: `No se puede encender: ${problem}`, integration: serializeIntegration(off), stats: await stats(off.id) },
          { status: 400 },
        );
      }
    }

    return NextResponse.json({ integration: serializeIntegration(saved), stats: await stats(saved.id) });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

export const GET = withMaintenanceGuard(handleGET);
export const PATCH = withMaintenanceGuard(handlePATCH);
