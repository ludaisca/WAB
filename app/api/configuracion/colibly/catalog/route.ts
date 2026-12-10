import { withMaintenanceGuard } from "@/lib/maintenance-guard";
import { NextResponse } from "next/server";
import { rateLimit } from "@/lib/rate-limit";
import { colibly } from "@/lib/colibly/client";
import { MASK, coliblyErrorResponse, requireAdmin, savedApiKey } from "@/lib/colibly/admin";

// Solo lectura en Colibly: cuenta, números y plantillas para llenar
// los selectores de la configuración. Acepta una llave aún sin guardar
// ("Probar conexión") o usa la guardada.
async function handlePOST(req: Request) {
  try {
    const gate = await requireAdmin();
    if ("response" in gate) return gate.response;
    const { allowed } = await rateLimit(`colibly-catalog:${gate.userId}`, 30, 600);
    if (!allowed) return NextResponse.json({ error: "Demasiadas consultas, espera unos minutos" }, { status: 429 });

    const body = (await req.json().catch(() => ({}))) as { apiKey?: string };
    let apiKey = body.apiKey?.trim();
    if (!apiKey || apiKey === MASK) {
      const saved = await savedApiKey(gate.userId);
      if (!saved) return NextResponse.json({ error: "Captura la llave de API de Colibly" }, { status: 400 });
      apiKey = saved;
    }

    const me = await colibly.me(apiKey);
    const [channels, templates] = await Promise.all([colibly.channels(apiKey), colibly.templates(apiKey)]);

    return NextResponse.json({
      organization: me.organization,
      keyName: me.key.name,
      access: me.access,
      missingScopes: ["contacts:write", "messages:send"].filter((s) => !me.key.scopes.includes(s)),
      channels,
      templates,
    });
  } catch (error) {
    return coliblyErrorResponse(error);
  }
}

export const POST = withMaintenanceGuard(handlePOST);
