import { randomBytes } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Bd } from "./bd.js";
import { huella, iguales } from "./cifrado.js";
import type { Config } from "./config.js";

const GALLETA = "sesion";
const DIAS = 14;
const VENTANA_MS = 15 * 60_000;
const INTENTOS_POR_IP = 5;
const INTENTOS_TOTALES = 50;

export class Sesiones {
  readonly #bd: Bd;
  readonly #config: Pick<Config, "adminUsuario" | "adminClave" | "cookieSegura">;
  readonly #fallos = new Map<string, number[]>();

  constructor(bd: Bd, config: Pick<Config, "adminUsuario" | "adminClave" | "cookieSegura">) {
    this.#bd = bd;
    this.#config = config;
  }

  // La sesión queda ligada a la contraseña vigente: cambiarla en el servidor
  // cierra las sesiones abiertas.
  #huella(galleta: string): string {
    return huella(`${galleta}:${huella(this.#config.adminClave)}`);
  }

  #recientes(llave: string, ahora: number): number[] {
    const vivos = (this.#fallos.get(llave) ?? []).filter((t) => ahora - t < VENTANA_MS);
    if (vivos.length) this.#fallos.set(llave, vivos);
    else this.#fallos.delete(llave);
    return vivos;
  }

  async entrar(c: Context, usuario: string, clave: string): Promise<"ok" | "incorrecta" | "espera"> {
    const ahora = Date.now();
    // El proxy agrega al final la dirección de quien se conectó; lo anterior
    // lo puede inventar el cliente.
    const ip = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() || "directa";
    if (this.#recientes(ip, ahora).length >= INTENTOS_POR_IP || this.#recientes("*", ahora).length >= INTENTOS_TOTALES) return "espera";

    const usuarioBien = iguales(usuario.trim().toLowerCase(), this.#config.adminUsuario.toLowerCase());
    const claveBien = iguales(clave, this.#config.adminClave);
    if (!usuarioBien || !claveBien) {
      for (const llave of [ip, "*"]) this.#fallos.set(llave, [...this.#recientes(llave, ahora), ahora]);
      return "incorrecta";
    }
    this.#fallos.delete(ip);

    const galleta = randomBytes(32).toString("base64url");
    await this.#bd`delete from sesiones where vence_en < now()`;
    await this.#bd`insert into sesiones (huella, vence_en) values (${this.#huella(galleta)}, now() + make_interval(days => ${DIAS}))`;
    setCookie(c, GALLETA, galleta, {
      httpOnly: true, secure: this.#config.cookieSegura, sameSite: "Lax", path: "/", maxAge: DIAS * 86_400,
    });
    return "ok";
  }

  async salir(c: Context): Promise<void> {
    const galleta = getCookie(c, GALLETA);
    if (galleta) await this.#bd`delete from sesiones where huella = ${this.#huella(galleta)}`;
    deleteCookie(c, GALLETA, { path: "/", secure: this.#config.cookieSegura });
  }

  async activa(c: Context): Promise<boolean> {
    const galleta = getCookie(c, GALLETA);
    if (!galleta) return false;
    const [s] = await this.#bd`select 1 from sesiones where huella = ${this.#huella(galleta)} and vence_en > now()`;
    return s !== undefined;
  }

  exigir(): MiddlewareHandler {
    return async (c, sigue) => {
      if (!(await this.activa(c))) return c.json({ error: "Inicia sesión para continuar." }, 401);
      await sigue();
    };
  }
}
