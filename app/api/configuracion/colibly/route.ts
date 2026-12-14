import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { encrypt } from "@/lib/crypto";
import { getUserAccountIds } from "@/lib/shared-accounts";
import { colibly } from "@/lib/colibly/client";
import { configProblem } from "@/lib/colibly/push";
import { COLIBLY_LABELS, MAX_EXECUTIVES, MESSAGE_TEXT_MAX, VALUE_SOURCES, isQrChannel } from "@/lib/colibly/shared";
import { MASK, coliblyErrorResponse, requireAdmin, serializeIntegration } from "@/lib/colibly/admin";

async function stats(integrationId: string) {
  const rows = await prisma.coliblyLeadPush.groupBy({
    by: ["status"],
    where: { integrationId },
    _count: { _all: true },
  });
  const out: Record<string, number> = { SENT: 0, FAILED: 0, PENDING: 0 };
  for (const r of rows) out[r.status] = r._count._all;
  return out;
}

const MAX_INTEGRATIONS = 20;
const nameSchema = z.string({ message: "Ponle un nombre al envío" }).trim().min(1, "Ponle un nombre al envío").max(60);

async function handleGET() {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const rows = await prisma.coliblyIntegration.findMany({ where: { userId: gate.userId }, orderBy: { createdAt: "asc" } });
    return NextResponse.json({
      items: await Promise.all(rows.map(async (i) => ({ integration: serializeIntegration(i), stats: await stats(i.id) }))),
    });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

// Envío nuevo, apagado. Hereda la llave, el número y el texto del primero para
// no capturarlos otra vez; cuentas, grupo y ejecutivos se eligen aparte.
async function handlePOST(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const parsed = z.object({ name: nameSchema }).safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });

    const rows = await prisma.coliblyIntegration.findMany({ where: { userId: gate.userId }, orderBy: { createdAt: "asc" } });
    if (rows.length >= MAX_INTEGRATIONS) return NextResponse.json({ error: `Máximo ${MAX_INTEGRATIONS} envíos` }, { status: 400 });
    const base = rows.find((r) => r.apiKey);
    const qr = isQrChannel(base?.channelKind);
    const created = await prisma.coliblyIntegration.create({
      data: {
        userId: gate.userId,
        name: parsed.data.name,
        apiKey: base?.apiKey,
        organizationName: base?.organizationName,
        channelId: base?.channelId,
        channelName: base?.channelName,
        channelKind: base?.channelKind,
        messageText: base?.messageText,
        recipientMode: qr ? "conversation" : "lead",
      },
    });
    return NextResponse.json({ integration: serializeIntegration(created), stats: await stats(created.id) }, { status: 201 });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

// Solo envíos apagados y sin historial: borrar la fila borra sus
// ColiblyLeadPush, y sin ellos un lead ya mandado podría repetirse.
async function handleDELETE(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const id = new URL(req.url).searchParams.get("id") ?? "";
    const { count } = await prisma.coliblyIntegration.deleteMany({
      where: { id, userId: gate.userId, enabled: false, pushes: { none: {} } },
    });
    if (count === 0) {
      return NextResponse.json({ error: "Solo se puede eliminar un envío apagado y sin leads enviados" }, { status: 400 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

const labelValues = COLIBLY_LABELS.map((l) => l.value) as [string, ...string[]];
const sourceValues = VALUE_SOURCES.map((s) => s.value) as [string, ...string[]];

const patchSchema = z.object({
  // Sin id = primera configuración (aún no hay ningún envío).
  id: z.string().max(64).optional(),
  name: nameSchema.optional(),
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

    const all = await prisma.coliblyIntegration.findMany({ where: { userId: gate.userId }, orderBy: { createdAt: "asc" } });
    const current = all.find((i) => i.id === body.id) ?? null;
    if (body.id ? !current : all.length > 0) return NextResponse.json({ error: "Envío no encontrado" }, { status: 404 });
    const others = all.filter((i) => i.id !== current?.id);
    const data: Record<string, unknown> = {};

    for (const key of [
      "name", "channelId", "channelName", "channelKind", "recipientMode", "conversationId", "conversationName",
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

    // Una cuenta pertenece a un solo envío; si no, el lead le tocaría a dos equipos.
    const accountIds = body.accountIds ?? current?.accountIds ?? [];
    const clash = others.find((o) => o.accountIds.some((id) => accountIds.includes(id)));
    if (clash && (body.accountIds !== undefined || body.enabled)) {
      const names = await prisma.wAAccount.findMany({
        where: { id: { in: clash.accountIds.filter((id) => accountIds.includes(id)) } },
        select: { name: true },
      });
      return NextResponse.json(
        { error: `${names.map((n) => n.name).join(", ")} ya está en el envío "${clash.name}". Quítala de ahí primero.` },
        { status: 400 },
      );
    }
    const willBeEnabled = (data.enabled as boolean | undefined) ?? current?.enabled ?? false;
    const catchAll = others.find((o) => o.enabled && o.accountIds.length === 0);
    if (willBeEnabled && accountIds.length === 0 && catchAll) {
      return NextResponse.json(
        { error: `Elige las cuentas de este envío: "${catchAll.name}" ya cubre todas las demás` },
        { status: 400 },
      );
    }

    const saved = current
      ? await prisma.coliblyIntegration.update({ where: { id: current.id }, data })
      : await prisma.coliblyIntegration.create({ data: { userId: gate.userId, ...data } });

    // La llave es una sola para todos los envíos del admin.
    if (data.apiKey !== undefined && others.length > 0) {
      await prisma.coliblyIntegration.updateMany({
        where: { userId: gate.userId, id: { not: saved.id } },
        data: {
          apiKey: saved.apiKey,
          organizationName: saved.organizationName,
          ...(saved.apiKey ? {} : { enabled: false }),
        },
      });
    }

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
export const POST = withMaintenanceGuard(handlePOST);
export const DELETE = withMaintenanceGuard(handleDELETE);
export const PATCH = withMaintenanceGuard(handlePATCH);
