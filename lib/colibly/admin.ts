// Helpers compartidos por las rutas /api/configuracion/colibly/**.
import { NextResponse } from "next/server";
import type { ColiblyIntegration } from "@prisma/client";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto";
import { ColiblyError } from "./client";
import { parseExecutives } from "./shared";

export const MASK = "••••••••";

/** Sesión admin o la respuesta de error lista para devolver. */
export async function requireAdmin(): Promise<{ userId: string } | { response: NextResponse }> {
  const session = await auth();
  if (!session?.user?.id) return { response: NextResponse.json({ error: "No autorizado" }, { status: 401 }) };
  if (session.user.role !== "admin") return { response: NextResponse.json({ error: "No autorizado" }, { status: 403 }) };
  return { userId: session.user.id };
}

export function serializeIntegration(i: ColiblyIntegration | null) {
  if (!i) return null;
  return {
    id: i.id,
    name: i.name,
    enabled: i.enabled,
    hasApiKey: Boolean(i.apiKey),
    apiKey: i.apiKey ? MASK : null,
    organizationName: i.organizationName,
    channelId: i.channelId,
    channelName: i.channelName,
    channelKind: i.channelKind,
    recipientMode: i.recipientMode,
    fixedPhone: i.fixedPhone,
    conversationId: i.conversationId,
    conversationName: i.conversationName,
    messageText: i.messageText,
    executives: parseExecutives(i.executives),
    executiveCursor: i.executiveCursor,
    templateName: i.templateName,
    templateLanguage: i.templateLanguage,
    templateValues: i.templateValues ?? {},
    labels: i.labels,
    accountIds: i.accountIds,
    scorerIds: i.scorerIds,
    activatedAt: i.activatedAt?.toISOString() ?? null,
    includeExisting: i.includeExisting,
    lastRunAt: i.lastRunAt?.toISOString() ?? null,
    lastError: i.lastError,
  };
}

/** Llave guardada (descifrada) o null si aún no hay. Todos los envíos del admin comparten la misma. */
export async function savedApiKey(userId: string): Promise<string | null> {
  const saved = await prisma.coliblyIntegration.findFirst({ where: { userId, apiKey: { not: null } }, select: { apiKey: true } });
  return saved?.apiKey ? decrypt(saved.apiKey) : null;
}

export function coliblyErrorResponse(err: unknown) {
  if (err instanceof ColiblyError) {
    const status = err.status === 401 || err.status === 403 ? 400 : 502;
    const msg = err.status === 401 ? "Colibly rechazó la llave de API" : `Colibly: ${err.message}`;
    return NextResponse.json({ error: msg, code: err.code }, { status });
  }
  const message = err instanceof Error ? err.message : "Error interno";
  return NextResponse.json({ error: message }, { status: 500 });
}
