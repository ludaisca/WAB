import { readFile } from "node:fs/promises";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import type { Bd } from "./bd.js";
import type { Cifrado } from "./cifrado.js";
import type { Config } from "./config.js";
import type { Motor } from "./limenka/motor.js";
import { leerCuerpo } from "./rutas/comun.js";
import { rutasConexion } from "./rutas/conexion.js";
import { rutasDatos } from "./rutas/datos.js";
import { rutasDescargas } from "./rutas/descargas.js";
import { Sesiones } from "./sesion.js";

export function crearApp(o: { bd: Bd; cifrado: Cifrado; motor: Motor; config: Config; carpetaWeb: string | null }): Hono {
  const { bd, config } = o;
  const sesiones = new Sesiones(bd, config);
  const app = new Hono();

  app.use(secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'none'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], fontSrc: ["'self'"],
      imgSrc: ["'self'", "data:"], connectSrc: ["'self'"], baseUri: ["'none'"], formAction: ["'self'"], frameAncestors: ["'none'"],
    },
    xFrameOptions: "DENY",
    referrerPolicy: "no-referrer",
  }));
  app.use(async (c, sigue) => {
    await sigue();
    c.header("X-Robots-Tag", "noindex, nofollow");
  });
  app.use(compress());

  app.get("/salud", async (c) => {
    try {
      await bd`select 1`;
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  const api = new Hono();
  api.use(async (c, sigue) => {
    c.header("Cache-Control", "no-store");
    // Otro sitio no puede mandar cambios con la sesión del usuario.
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origen = c.req.header("origin");
      const anfitrion = c.req.header("host");
      if (!origen || !anfitrion || URL.parse(origen)?.host !== anfitrion) return c.json({ error: "Solicitud de otro origen." }, 403);
    }
    await sigue();
  });
  api.use(bodyLimit({ maxSize: 32 * 1024, onError: (c) => c.json({ error: "La solicitud es demasiado grande." }, 413) }));

  api.get("/sesion", async (c) => c.json({ activa: await sesiones.activa(c) }));
  api.post("/sesion", async (c) => {
    const d = await leerCuerpo(c, z.object({ usuario: z.string().min(1).max(200), clave: z.string().min(1).max(500) }));
    const r = await sesiones.entrar(c, d.usuario, d.clave);
    if (r === "ok") return c.json({ activa: true });
    return r === "espera"
      ? c.json({ error: "Demasiados intentos. Espera 15 minutos." }, 429)
      : c.json({ error: "El usuario o la contraseña no coinciden." }, 401);
  });
  api.delete("/sesion", async (c) => {
    await sesiones.salir(c);
    return c.json({ activa: false });
  });

  // De aquí en adelante todo exige sesión.
  api.use(sesiones.exigir());
  api.route("/conexion", rutasConexion({ bd, cifrado: o.cifrado, limenkaUrl: config.limenkaUrl }));
  api.route("/descargas", rutasDescargas({ bd, motor: o.motor }));
  api.route("/datos", rutasDatos({ bd }));
  api.all("*", (c) => c.json({ error: "No existe esa ruta." }, 404));
  app.route("/api", api);

  if (o.carpetaWeb) {
    const raiz = o.carpetaWeb;
    app.use("/assets/*", serveStatic({ root: raiz, onFound: (_r, c) => c.header("Cache-Control", "public, max-age=31536000, immutable") }));
    app.all("/assets/*", (c) => c.text("No encontrado", 404));
    app.get("*", async (c) => {
      c.header("Cache-Control", "no-cache");
      return c.html(await readFile(`${raiz}/index.html`, "utf8"));
    });
  }

  app.onError((error, c) => {
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    console.error("[http]", c.req.method, c.req.path, error);
    return c.json({ error: "Ocurrió un error interno." }, 500);
  });
  return app;
}
