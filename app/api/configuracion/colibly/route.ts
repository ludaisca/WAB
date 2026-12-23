import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { encrypt } from "@/lib/crypto";
import { getUserAccountIds } from "@/lib/shared-accounts";
import { colibly } from "@/lib/colibly/client";
import { configProblem, loadRoutes } from "@/lib/colibly/push";
import {
  COLIBLY_LABELS,
  MAX_EXECUTIVES,
  executivesIdentity,
  parseExecutives,
  MAX_ROUTES,
  MAX_ROUTE_WORDS,
  MESSAGE_TEXT_MAX,
  VALUE_SOURCES,
  isQrChannel,
  parseRouteWords,
} from "@/lib/colibly/shared";
import { MASK, coliblyErrorResponse, requireAdmin, serializeIntegration } from "@/lib/colibly/admin";

async function stats(integrationId: string) {
  const rows = await prisma.coliblyLeadPush.groupBy({
    by: ["status"],
    where: { integrationId },
    _count: { _all: true },
  });
  const out: Record<string, number> = { SENT: 0, FAILED: 0, PENDING: 0, SKIPPED: 0 };
  for (const r of rows) out[r.status] = r._count._all;
  return out;
}

const MAX_INTEGRATIONS = 20;
const nameSchema = z.string({ message: "Ponle un nombre al envío" }).trim().min(1, "Ponle un nombre al envío").max(60);

async function handleGET() {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const rows = await prisma.coliblyIntegration.findMany({ where: { userId: gate.userId, archivedAt: null }, orderBy: { createdAt: "asc" } });
    return NextResponse.json({
      items: await Promise.all(
        rows.map(async (i) => ({ integration: serializeIntegration(i, await loadRoutes(i.id)), stats: await stats(i.id) })),
      ),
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

    const rows = await prisma.coliblyIntegration.findMany({ where: { userId: gate.userId, archivedAt: null }, orderBy: { createdAt: "asc" } });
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

// Solo envíos apagados. Sin historial se borra la fila; con historial se
// archiva (desaparece de la pantalla), porque borrarla borraría sus
// ColiblyLeadPush y un lead ya mandado podría repetirse desde otro envío.
async function handleDELETE(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const id = new URL(req.url).searchParams.get("id") ?? "";
    const target = await prisma.coliblyIntegration.findFirst({
      where: { id, userId: gate.userId, archivedAt: null },
      select: { id: true, enabled: true, _count: { select: { pushes: true } } },
    });
    if (!target) return NextResponse.json({ error: "Envío no encontrado" }, { status: 404 });
    if (target.enabled) return NextResponse.json({ error: "Apaga el envío antes de eliminarlo" }, { status: 400 });
    if (target._count.pushes === 0) {
      await prisma.coliblyIntegration.delete({ where: { id: target.id } });
    } else {
      await prisma.coliblyIntegration.update({ where: { id: target.id }, data: { archivedAt: new Date(), enabled: false } });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

const labelValues = COLIBLY_LABELS.map((l) => l.value) as [string, ...string[]];
const sourceValues = VALUE_SOURCES.map((s) => s.value) as [string, ...string[]];

/** Alias (no interface) para que Prisma lo acepte como JSON. */
type CleanExecutive = { name: string; phone: string; paused?: boolean };

const executivesSchema = z
  .array(z.object({ name: z.string().trim().max(60), phone: z.string().trim().max(30), paused: z.boolean().optional() }))
  .max(MAX_EXECUTIVES);

/** Limpia la lista de ejecutivos; devuelve el error si un número no alcanza 10 dígitos. */
function cleanExecutives(raw: z.infer<typeof executivesSchema>): { list: CleanExecutive[] } | { error: string } {
  const list = raw
    .map((e) => ({ name: e.name, phone: e.phone.replace(/\D/g, ""), ...(e.paused ? { paused: true } : {}) }))
    .filter((e) => e.name || e.phone);
  const bad = list.find((e) => e.phone.length < 10);
  if (bad) return { error: `El número de ${bad.name || "un ejecutivo"} debe tener al menos 10 dígitos` };
  return { list };
}

const routeSchema = z.object({
  id: z.string().max(64).optional(),
  name: z.string().trim().min(1, "Ponle nombre a cada regla").max(60),
  words: z.array(z.string().max(60)).max(MAX_ROUTE_WORDS),
  firstWordOnly: z.boolean().optional(),
  detectedWords: z.array(z.string().max(60)).max(MAX_ROUTE_WORDS).optional(),
  accountIds: z.array(z.string()).max(200),
  conversationId: z.string().max(64).nullable(),
  conversationName: z.string().max(200).nullable().optional(),
  executives: executivesSchema,
});

interface RouteInput {
  id?: string;
  name: string;
  words: string[];
  firstWordOnly: boolean;
  detectedWords: string[];
  accountIds: string[];
  conversationId: string;
  conversationName: string | null;
  executives: CleanExecutive[];
}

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
  executives: executivesSchema.optional(),
  routes: z.array(routeSchema).max(MAX_ROUTES).optional(),
  fallbackMode: z.enum(["send", "skip", "balance"]).optional(),
  templateName: z.string().max(512).nullable().optional(),
  templateLanguage: z.string().max(15).nullable().optional(),
  templateValues: z
    .record(z.string().max(60), z.object({ source: z.enum(sourceValues), text: z.string().max(1000).optional() }))
    .optional(),
  labels: z.array(z.enum(labelValues)).max(5).optional(),
  accountIds: z.array(z.string()).max(200).optional(),
  scorerIds: z.array(z.string()).max(200).optional(),
  includeExisting: z.boolean().optional(),
  // Versión que tenía la pantalla al abrir el envío (ver ColiblyIntegration.configVersion).
  configVersion: z.number().int().min(0).optional(),
});

async function handlePATCH(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;

    const parsed = patchSchema.safeParse(await req.json());
    if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    const body = parsed.data;

    const all = await prisma.coliblyIntegration.findMany({ where: { userId: gate.userId, archivedAt: null }, orderBy: { createdAt: "asc" } });
    const current = all.find((i) => i.id === body.id) ?? null;
    if (body.id ? !current : all.length > 0) return NextResponse.json({ error: "Envío no encontrado" }, { status: 404 });
    const others = all.filter((i) => i.id !== current?.id);
    if (current && body.configVersion !== undefined && body.configVersion !== current.configVersion) {
      return NextResponse.json(
        {
          error: "Este envío se guardó desde otra pantalla después de que abriste esta. Recarga la página para ver la versión actual; si guardas aquí perderías esos cambios.",
          conflict: true,
        },
        { status: 409 },
      );
    }
    const data: Record<string, unknown> = {};
    // Encender o apagar no cambia la configuración; cualquier otro campo sí.
    const changesConfig = Object.entries(body).some(([k, v]) => v !== undefined && !["id", "enabled", "configVersion"].includes(k));
    if (current && changesConfig) data.configVersion = { increment: 1 };

    for (const key of [
      "name", "channelId", "channelName", "channelKind", "recipientMode", "conversationId", "conversationName",
      "messageText", "templateName", "templateLanguage", "templateValues", "labels", "includeExisting", "fallbackMode",
    ] as const) {
      if (body[key] !== undefined) data[key] = body[key];
    }
    if (body.fixedPhone !== undefined) {
      const digits = (body.fixedPhone ?? "").replace(/\D/g, "");
      if (digits && digits.length < 10) return NextResponse.json({ error: "El número fijo debe tener al menos 10 dígitos" }, { status: 400 });
      data.fixedPhone = digits || null;
    }

    if (body.executives !== undefined) {
      const cleaned = cleanExecutives(body.executives);
      if ("error" in cleaned) return NextResponse.json({ error: cleaned.error }, { status: 400 });
      const list = cleaned.list;
      data.executives = list;
      // Si cambia quién está en la lista, el turno vuelve a empezar por el primero
      // (pausar o reactivar a alguien no lo reinicia).
      if (executivesIdentity(list) !== executivesIdentity(parseExecutives(current?.executives))) data.executiveCursor = 0;
    }

    const own = new Set(await getUserAccountIds(gate.userId));

    // Reglas de reparto: se validan todas antes de tocar nada.
    let routes: RouteInput[] | null = null;
    if (body.routes !== undefined) {
      routes = [];
      for (const r of body.routes) {
        const words = parseRouteWords(r.words.join(" "));
        const detectedWords = parseRouteWords((r.detectedWords ?? []).join(" "));
        if (words.length === 0 && detectedWords.length === 0 && r.accountIds.length === 0) {
          return NextResponse.json(
            { error: `La regla "${r.name}" necesita al menos una condición: palabras de campaña, lo que detectó el calificador o cuentas` },
            { status: 400 },
          );
        }
        if (!r.conversationId) return NextResponse.json({ error: `Elige el grupo de la regla "${r.name}"` }, { status: 400 });
        if (r.accountIds.some((id) => !own.has(id))) return NextResponse.json({ error: "Cuenta inválida" }, { status: 400 });
        const cleaned = cleanExecutives(r.executives);
        if ("error" in cleaned) return NextResponse.json({ error: `${r.name}: ${cleaned.error}` }, { status: 400 });
        routes.push({
          id: r.id,
          name: r.name,
          words,
          firstWordOnly: r.firstWordOnly ?? false,
          detectedWords,
          accountIds: r.accountIds,
          conversationId: r.conversationId,
          conversationName: r.conversationName ?? null,
          executives: cleaned.list,
        });
      }
    }

    // Sin reglas no hay entre quién repartir: todo va al grupo del envío.
    if (routes?.length === 0 && (body.fallbackMode ?? current?.fallbackMode) === "balance") data.fallbackMode = "send";

    if (body.accountIds !== undefined) {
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

    if (routes) await saveRoutes(saved.id, routes);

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
          { error: `No se puede encender: ${problem}`, integration: serializeIntegration(off, await loadRoutes(off.id)), stats: await stats(off.id) },
          { status: 400 },
        );
      }
    }

    return NextResponse.json({ integration: serializeIntegration(saved, await loadRoutes(saved.id)), stats: await stats(saved.id) });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

/**
 * Reemplaza las reglas del envío por la lista recibida, en ese orden. Las que
 * conservan id se actualizan (y su turno solo vuelve a empezar si cambian sus
 * ejecutivos); las que ya no vienen se borran. El historial no se toca: los
 * envíos guardan su propio grupo.
 */
async function saveRoutes(
  integrationId: string,
  routes: RouteInput[],
) {
  const existing = await prisma.coliblyRoute.findMany({ where: { integrationId } });
  const byId = new Map(existing.map((r) => [r.id, r]));
  const keep = new Set(routes.map((r) => r.id).filter((id): id is string => Boolean(id && byId.has(id))));
  await prisma.$transaction([
    prisma.coliblyRoute.deleteMany({ where: { integrationId, id: { notIn: [...keep] } } }),
    ...routes.map((r, position) => {
      const fields = {
        position,
        name: r.name,
        words: r.words,
        firstWordOnly: r.firstWordOnly,
        detectedWords: r.detectedWords,
        accountIds: r.accountIds,
        conversationId: r.conversationId,
        conversationName: r.conversationName,
        executives: r.executives,
      };
      const prev = r.id ? byId.get(r.id) : undefined;
      if (prev) {
        const reset = executivesIdentity(r.executives) !== executivesIdentity(parseExecutives(prev.executives));
        return prisma.coliblyRoute.update({ where: { id: prev.id }, data: { ...fields, ...(reset ? { executiveCursor: 0 } : {}) } });
      }
      return prisma.coliblyRoute.create({ data: { integrationId, ...fields } });
    }),
  ]);
}

export const GET = withMaintenanceGuard(handleGET);
export const POST = withMaintenanceGuard(handlePOST);
export const DELETE = withMaintenanceGuard(handleDELETE);
export const PATCH = withMaintenanceGuard(handlePATCH);
