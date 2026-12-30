import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";

export async function leerCuerpo<T extends z.ZodType>(c: Context, esquema: T): Promise<z.output<T>> {
  const crudo: unknown = await c.req.json().catch(() => {
    throw new HTTPException(400, { message: "La solicitud no es válida." });
  });
  return validar(esquema, crudo);
}

export function validar<T extends z.ZodType>(esquema: T, crudo: unknown): z.output<T> {
  const r = esquema.safeParse(crudo);
  if (!r.success) throw new HTTPException(400, { message: r.error.issues[0]?.message ?? "La solicitud no es válida." });
  return r.data;
}
