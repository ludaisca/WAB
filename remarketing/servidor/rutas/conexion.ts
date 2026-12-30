import { Hono } from "hono";
import { z } from "zod";
import type { Bd } from "../bd.js";
import type { Cifrado } from "../cifrado.js";
import { ClienteLimenka, LimenkaNoDisponible, TokenRechazado, vencimientoDe } from "../limenka/cliente.js";
import { ahoraEnMexico, esDia } from "../tiempo.js";
import { leerCuerpo } from "./comun.js";

export function rutasConexion(o: { bd: Bd; cifrado: Cifrado; limenkaUrl: string }): Hono {
  const { bd } = o;
  const app = new Hono();

  const ver = async () => {
    const [c] = await bd`
      select token_cifrado is not null as conectada, token_guardado_en, usuario, rol, esferas, vence_en, problema,
        auto_activa, auto_hora, auto_desde::text, auto_dias_notas
      from conexion`;
    return c;
  };

  app.get("/", async (c) => c.json(await ver()));

  // El token se prueba contra Limenka antes de guardarse y nunca se devuelve.
  app.put("/token", async (c) => {
    const { token } = await leerCuerpo(c, z.object({
      token: z.string().transform((t) => t.trim().replace(/^Bearer\s+/i, "")).pipe(
        z.string().min(20, "Pega el token completo.").max(4000, "Ese texto es demasiado largo para ser un token.").regex(/^[\x21-\x7e]+$/, "El token no lleva espacios ni saltos de línea."),
      ),
    }));
    const hoy = ahoraEnMexico().dia;
    try {
      const p = await new ClienteLimenka({ url: o.limenkaUrl, token, intentos: 2, espera: 1000, limiteMs: 30_000 }).pagina({ desde: hoy, hasta: hoy, pagina: 1 });
      const esferas = [...new Set(p.ejecutivos.datos.map((e) => e.grupo).filter((g): g is string => !!g))].sort();
      await bd`
        update conexion set token_cifrado = ${o.cifrado.cifrar(token)}, token_guardado_en = now(), usuario = ${p.usuario.nombre},
          rol = ${p.usuario.rol}, esferas = ${esferas}, vence_en = ${vencimientoDe(token)}, problema = null`;
    } catch (error) {
      if (error instanceof TokenRechazado) return c.json({ error: "Limenka no aceptó ese token. Revisa que esté completo y vigente." }, 422);
      if (error instanceof LimenkaNoDisponible) return c.json({ error: error.message }, 502);
      throw error;
    }
    return c.json(await ver());
  });

  app.put("/automatica", async (c) => {
    const d = await leerCuerpo(c, z.object({
      activa: z.boolean(),
      hora: z.number().int().min(0).max(23),
      desde: z.string().refine(esDia, "La fecha inicial no es válida."),
      diasNotas: z.number().int().min(1, "Pide al menos 1 día de seguimientos.").max(730, "El máximo es 730 días de seguimientos."),
    }));
    if (d.desde > ahoraEnMexico().dia) return c.json({ error: "La fecha inicial no puede ser futura." }, 400);
    await bd`update conexion set auto_activa = ${d.activa}, auto_hora = ${d.hora}, auto_desde = ${d.desde}, auto_dias_notas = ${d.diasNotas}`;
    return c.json(await ver());
  });

  return app;
}
