import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getUserAccountIds } from "@/lib/shared-accounts";
import { rateLimit } from "@/lib/rate-limit";
import { backfillAutoOriginTags } from "@/lib/whatsapp/auto-tag";

// "Aplicar a chats existentes": etiqueta con la regla guardada los chats de la
// cuenta que aún no tienen etiqueta de origen. Idempotente (los ya
// etiquetados se saltan), así que repetirlo es seguro.
async function handlePOST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
    if (session.user.role !== "admin") return NextResponse.json({ error: "No autorizado" }, { status: 403 });

    const { id } = await params;
    const accountIds = await getUserAccountIds(session.user.id);
    if (!accountIds.includes(id)) return NextResponse.json({ error: "Cuenta no encontrada" }, { status: 404 });

    const { allowed } = await rateLimit(`auto-tag-backfill:${session.user.id}`, 10, 3600);
    if (!allowed) return NextResponse.json({ error: "Demasiadas solicitudes, intenta más tarde" }, { status: 429 });

    const result = await backfillAutoOriginTags(id);
    return NextResponse.json(result);
  } catch (error) {
    console.error("[api] auto-tag backfill:", error);
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 });
  }
}

export const POST = withMaintenanceGuard(handlePOST);
