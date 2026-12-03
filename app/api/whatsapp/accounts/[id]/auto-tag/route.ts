import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getUserAccountIds } from "@/lib/shared-accounts";
import { autoTagConfigSchema } from "@/lib/validations";

// Configuración del etiquetado automático por origen de una cuenta (ver
// lib/whatsapp/auto-tag.ts). Solo admin, como el resto de la configuración de
// cuentas; la cuenta debe estar entre las suyas (propias o compartidas).

// Unión con discriminante explícito: con `{ error } | { id }` TypeScript
// normaliza ambas ramas a `error?: …` y `access.error` queda como posible
// `undefined`, lo que rompía el tipo de retorno del handler.
type Access = { ok: false; error: NextResponse } | { ok: true; id: string };

async function authorize(params: Promise<{ id: string }>): Promise<Access> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: NextResponse.json({ error: "No autorizado" }, { status: 401 }) };
  if (session.user.role !== "admin") return { ok: false, error: NextResponse.json({ error: "No autorizado" }, { status: 403 }) };
  const { id } = await params;
  const accountIds = await getUserAccountIds(session.user.id);
  if (!accountIds.includes(id)) return { ok: false, error: NextResponse.json({ error: "Cuenta no encontrada" }, { status: 404 }) };
  return { ok: true, id };
}

async function readConfig(id: string) {
  const account = await prisma.wAAccount.findUnique({
    where: { id },
    select: {
      autoTagEnabled: true,
      autoTagPhrases: true,
      autoTagMatchTag: { select: { name: true } },
      autoTagDefaultTag: { select: { name: true } },
    },
  });
  if (!account) return null;
  return {
    enabled: account.autoTagEnabled,
    phrases: account.autoTagPhrases,
    matchTagName: account.autoTagMatchTag?.name ?? null,
    defaultTagName: account.autoTagDefaultTag?.name ?? null,
  };
}

async function resolveTagId(name: string | null): Promise<string | null> {
  if (!name) return null;
  const tag = await prisma.tag.upsert({
    where: { name },
    create: { name },
    update: {},
    select: { id: true },
  });
  return tag.id;
}

async function handleGET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const access = await authorize(params);
    if (!access.ok) return access.error;
    const config = await readConfig(access.id);
    if (!config) return NextResponse.json({ error: "Cuenta no encontrada" }, { status: 404 });
    return NextResponse.json(config);
  } catch (error) {
    console.error("[api] auto-tag GET:", error);
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 });
  }
}

async function handlePUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const access = await authorize(params);
    if (!access.ok) return access.error;

    const parsed = autoTagConfigSchema.safeParse(await req.json());
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
    }
    const { enabled, phrases, matchTagName, defaultTagName } = parsed.data;

    const [matchTagId, defaultTagId] = await Promise.all([resolveTagId(matchTagName), resolveTagId(defaultTagName)]);
    await prisma.wAAccount.update({
      where: { id: access.id },
      data: {
        autoTagEnabled: enabled,
        autoTagPhrases: phrases,
        autoTagMatchTagId: matchTagId,
        autoTagDefaultTagId: defaultTagId,
      },
    });

    return NextResponse.json(await readConfig(access.id));
  } catch (error) {
    console.error("[api] auto-tag PUT:", error);
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 });
  }
}

export const GET = withMaintenanceGuard(handleGET);
export const PUT = withMaintenanceGuard(handlePUT);
