import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { coliblyPushQueue } from "@/lib/queue";
import { coliblyErrorResponse, requireAdmin } from "@/lib/colibly/admin";

// Vuelve a poner un envío fallido en cola. Los pasos que ya se hicieron
// (contacto, nota, mensaje) no se repiten: runPush() los salta.
async function handlePOST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const { id } = await params;

    const updated = await prisma.coliblyLeadPush.updateMany({
      where: { id, status: "FAILED", integration: { userId: gate.userId } },
      // updatedAt viejo para que la siguiente corrida lo tome sin esperar.
      data: { status: "PENDING", attempts: 0, retryable: true, error: null, updatedAt: new Date(Date.now() - 120_000) },
    });
    if (updated.count === 0) return NextResponse.json({ error: "Envío no encontrado o no está fallido" }, { status: 404 });

    const integration = await prisma.coliblyIntegration.findFirst({
      where: { userId: gate.userId, pushes: { some: { id } } },
      select: { enabled: true },
    });
    if (integration?.enabled) await coliblyPushQueue.add("run", {}, { attempts: 1, removeOnComplete: { count: 20 } });
    return NextResponse.json({ ok: true, queued: Boolean(integration?.enabled) });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

export const POST = withMaintenanceGuard(handlePOST);
