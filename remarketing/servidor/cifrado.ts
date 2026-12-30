import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

export class Cifrado {
  readonly #llave: Buffer;

  constructor(secreto: string) {
    this.#llave = Buffer.from(hkdfSync("sha256", secreto, "remarketing", "token-limenka", 32));
  }

  cifrar(texto: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.#llave, iv);
    const datos = Buffer.concat([c.update(texto, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), datos].map((b) => b.toString("base64url")).join(".");
  }

  descifrar(cifrado: string): string {
    const [iv, sello, datos] = cifrado.split(".").map((p) => Buffer.from(p, "base64url"));
    if (!iv || !sello || !datos) throw new Error("El token guardado está dañado.");
    const d = createDecipheriv("aes-256-gcm", this.#llave, iv, { authTagLength: 16 });
    d.setAuthTag(sello);
    return Buffer.concat([d.update(datos), d.final()]).toString("utf8");
  }
}

export const huella = (texto: string): string => createHash("sha256").update(texto).digest("hex");

export function iguales(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(huella(a)), Buffer.from(huella(b)));
}
