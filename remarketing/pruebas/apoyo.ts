import postgres from "postgres";
import { crearApp } from "../servidor/app.js";
import { conectar, migrar } from "../servidor/bd.js";
import { Cifrado } from "../servidor/cifrado.js";
import type { Config } from "../servidor/config.js";
import { Motor } from "../servidor/limenka/motor.js";
import { type Datos, LimenkaFalso } from "./limenka-falso.js";

const BASE = process.env.BD_PRUEBAS;
if (!BASE) throw new Error("Falta BD_PRUEBAS: la dirección de un Postgres desechable.");

/** Una base recién creada, un Limenka simulado y la app completa. */
export async function montar(datos: Datos) {
  const nombre = `prueba_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = postgres(BASE!, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${nombre}`);
  const direccion = new URL(BASE!);
  direccion.pathname = `/${nombre}`;
  const bdUrl = direccion.toString();
  const bd = conectar(bdUrl);
  await migrar(bd);
  const limenka = new LimenkaFalso(datos);
  const limenkaUrl = await limenka.abrir();
  const config: Config = {
    puerto: 0, bdUrl, claveCifrado: "clave-de-prueba-de-treinta-y-dos-o-mas", adminUsuario: "admin@prueba.mx", adminClave: "contraseña-larga-1",
    limenkaUrl, limenkaSimultaneas: 4, cookieSegura: true,
  };
  const cifrado = new Cifrado(config.claveCifrado);
  const nuevoMotor = () => new Motor({ bd, bdUrl, cifrado, limenkaUrl, simultaneas: 4, espera: 5 });
  const motor = nuevoMotor();
  const app = crearApp({ bd, cifrado, motor, config, carpetaWeb: null });
  let galleta = "";
  const pedir = async (metodo: string, ruta: string, cuerpo?: unknown, extra: Record<string, string> = {}) => {
    const r = await app.request(`http://app.prueba${ruta}`, {
      method: metodo,
      headers: { host: "app.prueba", origin: "http://app.prueba", cookie: galleta, ...(cuerpo ? { "content-type": "application/json" } : {}), ...extra },
      ...(cuerpo ? { body: JSON.stringify(cuerpo) } : {}),
    });
    const texto = await r.text();
    return { estado: r.status, cabeceras: r.headers, texto, json: texto.startsWith("{") ? JSON.parse(texto) : null };
  };
  const entrar = async () => {
    const r = await pedir("POST", "/api/sesion", { usuario: config.adminUsuario, clave: config.adminClave });
    galleta = r.cabeceras.get("set-cookie")?.split(";")[0] ?? "";
    return r;
  };
  const conectarToken = () => bd`update conexion set token_cifrado = ${cifrado.cifrar(limenka.token)}, auto_activa = false`;
  const ultima = async () => (await bd`select * from descargas order by id desc limit 1`)[0]!;
  const cuenta = async (tabla: string) => (await bd`select count(*)::int as n, count(*) filter (where ausente)::int as ausentes from ${bd(tabla)}`)[0] as { n: number; ausentes: number };
  const cerrar = async () => {
    await motor.detener();
    await limenka.cerrar();
    await bd.end({ timeout: 2 });
    await admin.unsafe(`drop database ${nombre} with (force)`);
    await admin.end();
  };
  return { bd, limenka, motor, nuevoMotor, config, pedir, entrar, conectarToken, ultima, cuenta, cerrar, olvidarSesion: () => { galleta = ""; }, galleta: () => galleta };
}
