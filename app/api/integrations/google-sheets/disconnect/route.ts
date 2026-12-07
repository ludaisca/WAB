import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto";
import { createGoogleOAuthClient } from "@/lib/google/oauth-client";

async function handlePOST() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const account = await prisma.googleAccount.findUnique({ where: { userId: session.user.id } });
  if (!account) {
    return NextResponse.json({ success: true });
  }

  try {
    const oauth2Client = createGoogleOAuthClient();
    await oauth2Client.revokeToken(decrypt(account.accessToken));
  } catch (err) {
    // No bloquea la desconexión local si Google ya invalidó el token por su
    // cuenta (ej. el usuario ya lo había revocado desde su cuenta de Google).
    console.error("[google-sheets] Error revocando token en Google:", err);
  }

  const disconnectedMessage =
    "Cuenta de Google desconectada. Vuelve a conectar para reanudar la sincronización.";

  // No borrar la fila: conserva spreadsheetId, legacyExportsMigratedAt y los
  // tokens cifrados para que al reconectar no se cree otra hoja ni la
  // migración vuelva a generar las exportaciones por defecto. "Desconectar"
  // solo deshabilita la cuenta; enabled=false impide usar los tokens viejos.
  await prisma.$transaction([
    prisma.googleAccount.update({
      where: { userId: session.user.id },
      data: {
        enabled: false,
        lastSyncError: null,
      },
    }),
    prisma.sheetExport.updateMany({
      where: { userId: session.user.id, enabled: true },
      data: { lastSyncError: disconnectedMessage },
    }),
  ]);

  return NextResponse.json({ success: true });
}

export const POST = withMaintenanceGuard(handlePOST);
