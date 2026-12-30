function requerida(nombre: string, minimo = 1): string {
  const valor = process.env[nombre]?.trim() ?? "";
  if (valor.length < minimo) {
    throw new Error(
      minimo > 1
        ? `Falta ${nombre} o es muy corta: necesita al menos ${minimo} caracteres.`
        : `Falta la variable ${nombre}.`,
    );
  }
  return valor;
}

export interface Config {
  puerto: number;
  bdUrl: string;
  claveCifrado: string;
  adminUsuario: string;
  adminClave: string;
  limenkaUrl: string;
  limenkaSimultaneas: number;
  cookieSegura: boolean;
}

export function leerConfig(): Config {
  return {
    puerto: Number(process.env.PUERTO ?? 4000),
    bdUrl: requerida("BD_URL"),
    claveCifrado: requerida("CLAVE_CIFRADO", 32),
    adminUsuario: requerida("ADMIN_USUARIO"),
    adminClave: requerida("ADMIN_CLAVE", 12),
    limenkaUrl: (process.env.LIMENKA_URL || "https://crmc.limenka360.com").replace(/\/+$/, ""),
    // El CRM de Limenka es de producción: pocas consultas a la vez.
    limenkaSimultaneas: Math.min(8, Math.max(1, Number(process.env.LIMENKA_SIMULTANEAS) || 4)),
    cookieSegura: process.env.COOKIE_SEGURA !== "no",
  };
}
