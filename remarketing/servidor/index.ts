import { serve } from "@hono/node-server";
import { fileURLToPath } from "node:url";
import { crearApp } from "./app.js";
import { conectar, migrar } from "./bd.js";
import { Cifrado } from "./cifrado.js";
import { leerConfig } from "./config.js";
import { Motor } from "./limenka/motor.js";

const config = leerConfig();
const bd = conectar(config.bdUrl);
const nuevas = await migrar(bd);
if (nuevas.length) console.log("[bd] migraciones aplicadas:", nuevas.join(", "));

const cifrado = new Cifrado(config.claveCifrado);
const motor = new Motor({ bd, bdUrl: config.bdUrl, cifrado, limenkaUrl: config.limenkaUrl, simultaneas: config.limenkaSimultaneas });
const app = crearApp({ bd, cifrado, motor, config, carpetaWeb: fileURLToPath(new URL("./web", import.meta.url)) });

const servidor = serve({ fetch: app.fetch, port: config.puerto, hostname: "0.0.0.0" }, (i) => console.log(`[http] escuchando en ${i.port}`));
motor.iniciar();

let cerrando = false;
async function cerrar(senal: string) {
  if (cerrando) return;
  cerrando = true;
  console.log(`[http] ${senal}: cerrando`);
  // Docker mata el proceso a los 10 s; lo que falte de la descarga se reanuda.
  setTimeout(() => process.exit(0), 9000).unref();
  servidor.close();
  await motor.detener();
  await bd.end({ timeout: 3 });
  process.exit(0);
}
process.on("SIGTERM", () => void cerrar("SIGTERM"));
process.on("SIGINT", () => void cerrar("SIGINT"));
