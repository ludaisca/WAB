// Ejecutivo al que se le asignó cada chat por el turno del envío a Colibly
// (ColiblyLeadPush.executiveName). Lo usan las exportaciones (CSV, Sheets y
// reportes) para la columna "Asignado a (Colibly)". Distinto de
// WAChat.assignedToId, la asignación interna de WAB.
import { prisma } from "@/lib/prisma";

const BATCH_SIZE = 2000;

/** chatId → "Nombre" (o "Nombre (no enviado)" si el envío falló sin reintento). Sin entrada = no se mandó a Colibly. */
export async function fetchColiblyAssignments(chatIds: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const unique = [...new Set(chatIds)];
  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    const rows = await prisma.coliblyLeadPush.findMany({
      where: { chatId: { in: unique.slice(i, i + BATCH_SIZE) }, OR: [{ executiveName: { not: null } }, { executivePhone: { not: null } }] },
      orderBy: [{ chatId: "asc" }, { createdAt: "desc" }],
      distinct: ["chatId"],
      select: { chatId: true, executiveName: true, executivePhone: true, status: true, retryable: true },
    });
    for (const r of rows) {
      const who = r.executiveName || r.executivePhone || "";
      const failed = r.status === "FAILED" && !r.retryable;
      result.set(r.chatId, failed ? `${who} (no enviado)` : who);
    }
  }
  return result;
}
