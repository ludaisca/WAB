import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { rateLimit } from "@/lib/rate-limit";
import { coliblyPushQueue } from "@/lib/queue";
import { coliblyErrorResponse, requireAdmin } from "@/lib/colibly/admin";

// "Ejecutar ahora": encola una corrida sin esperar al tick de 5 minutos.
// La corrida procesa todos los envíos encendidos. Misma cola (concurrency 1) que el tick, así que nunca corren a la vez.
async function handlePOST(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const { allowed } = await rateLimit(`colibly-run:${gate.userId}`, 10, 600);
    if (!allowed) return NextResponse.json({ error: "Demasiadas ejecuciones, espera unos minutos" }, { status: 429 });

    const { integrationId } = (await req.json().catch(() => ({}))) as { integrationId?: string };
    const integration = await prisma.coliblyIntegration.findFirst({
      where: { id: String(integrationId ?? ""), userId: gate.userId },
      select: { enabled: true },
    });
    if (!integration?.enabled) return NextResponse.json({ error: "Enciende el envío antes de ejecutarlo" }, { status: 400 });

    await coliblyPushQueue.add("run", {}, { attempts: 1, removeOnComplete: { count: 20 } });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

export const POST = withMaintenanceGuard(handlePOST);
