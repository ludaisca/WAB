import postgres from "postgres";
import type { Bd } from "../bd.js";
import type { Cifrado } from "../cifrado.js";
import { ahoraEnMexico, sumarDias } from "../tiempo.js";
import { ClienteLimenka, LimenkaNoDisponible, TokenRechazado } from "./cliente.js";
import { crearDescarga, DescargaEnCurso } from "./descargas.js";
import { guardarEjecutivos, guardarPagina, type Conteo } from "./guardar.js";

const CANDADO_MOTOR = 72_002;
const FALLAS_SEGUIDAS_MAX = 3;
const PAGINAS_MAX = 400;
// La descarga automática solo arranca cerca de su hora: guardar el token a
// media tarde no debe disparar sola una descarga completa.
const HORAS_DE_GRACIA = 4;

interface Descarga {
  id: number;
  desde: string;
  hasta: string;
  marca: Date;
}

interface VentanaPendiente {
  id: number;
  desde: string;
  hasta: string;
  con_notas: boolean;
}

export interface OpcionesMotor {
  bd: Bd;
  bdUrl: string;
  cifrado: Cifrado;
  limenkaUrl: string;
  simultaneas: number;
  /** Solo para pruebas. */
  espera?: number;
  cadaMs?: number;
}

/**
 * Hace las descargas de una en una. El avance vive en la base (cada tramo es
 * una fila), así que si el contenedor se reinicia, el siguiente continúa.
 */
export class Motor {
  readonly #o: OpcionesMotor;
  #reloj: NodeJS.Timeout | undefined;
  #trabajo: Promise<void> | undefined;
  #parando = false;

  constructor(opciones: OpcionesMotor) {
    this.#o = opciones;
  }

  iniciar(): void {
    this.#reloj = setInterval(() => this.despertar(), this.#o.cadaMs ?? 20_000);
    this.despertar();
  }

  despertar(): void {
    if (this.#parando || this.#trabajo) return;
    this.#trabajo = this.#turno()
      .catch((error) => console.error("[motor]", error))
      .finally(() => {
        this.#trabajo = undefined;
      });
  }

  /** Termina la página que esté en curso y deja lo demás para el siguiente arranque. */
  async detener(): Promise<void> {
    this.#parando = true;
    clearInterval(this.#reloj);
    await this.#trabajo;
  }

  async esperar(): Promise<void> {
    while (this.#trabajo) await this.#trabajo;
  }

  async #turno(): Promise<void> {
    await this.programarAutomatica();
    const { bd } = this.#o;
    const [d] = await bd<Descarga[]>`
      select id, desde::text, hasta::text, marca from descargas where estado in ('pendiente', 'en_curso')`;
    if (!d) return;

    // Durante un despliegue conviven el contenedor viejo y el nuevo. El candado
    // vive en una conexión propia y se suelta solo si el proceso muere.
    const guardia = postgres(this.#o.bdUrl, { max: 1, max_lifetime: null, onnotice: () => {} });
    try {
      const [c] = await guardia<{ libre: boolean }[]>`select pg_try_advisory_lock(${CANDADO_MOTOR}) as libre`;
      if (c?.libre) await this.#correr(d);
    } finally {
      await guardia.end({ timeout: 5 });
    }
  }

  async programarAutomatica(instante: Date = new Date()): Promise<void> {
    const { bd } = this.#o;
    const [c] = await bd<{ auto_hora: number; auto_desde: string; auto_dias_notas: number }[]>`
      select auto_hora, auto_desde::text, auto_dias_notas from conexion
      where auto_activa and token_cifrado is not null and problema is null`;
    if (!c) return;
    const { dia, hora } = ahoraEnMexico(instante);
    if (hora < c.auto_hora || hora >= c.auto_hora + HORAS_DE_GRACIA) return;
    const [ya] = await bd`select 1 from descargas where dia_programado = ${dia} or estado in ('pendiente', 'en_curso')`;
    if (ya) return;
    await crearDescarga(bd, {
      origen: "automatica", desde: c.auto_desde, hasta: dia, notasDesde: sumarDias(dia, -c.auto_dias_notas), diaProgramado: dia,
    }).catch((error) => {
      if (!(error instanceof DescargaEnCurso)) throw error;
    });
  }

  async #correr(d: Descarga): Promise<void> {
    const { bd } = this.#o;
    await bd`update descargas set estado = 'en_curso', iniciado_en = coalesce(iniciado_en, now()) where id = ${d.id}`;
    try {
      const [c] = await bd<{ token_cifrado: string | null }[]>`select token_cifrado from conexion`;
      if (!c?.token_cifrado) throw new TokenRechazado("No hay un token de Limenka guardado.");
      let token: string;
      try {
        token = this.#o.cifrado.descifrar(c.token_cifrado);
      } catch {
        throw new TokenRechazado("El token guardado no se puede leer: cambió la clave de cifrado. Guárdalo de nuevo.");
      }
      await this.#bajarTodo(d, token);
    } catch (error) {
      const conocido = error instanceof TokenRechazado || error instanceof LimenkaNoDisponible;
      if (!conocido) console.error("[motor] descarga", d.id, error);
      const mensaje = conocido ? error.message : "Ocurrió un error interno al guardar los datos. Revisa el registro del contenedor.";
      if (error instanceof TokenRechazado) await bd`update conexion set problema = ${mensaje}`;
      await bd`update descargas set estado = 'fallida', error = ${mensaje}, terminado_en = now() where id = ${d.id}`;
    }
  }

  async #bajarTodo(d: Descarga, token: string): Promise<void> {
    const { bd } = this.#o;
    let consultas = 0;
    const cliente = new ClienteLimenka({
      url: this.#o.limenkaUrl, token, alConsultar: () => consultas++,
      ...(this.#o.espera === undefined ? {} : { espera: this.#o.espera }),
    });
    const anotarConsultas = async () => {
      const n = consultas;
      consultas = 0;
      if (n) await bd`update descargas set consultas = consultas + ${n} where id = ${d.id}`;
    };

    try {
      const directorio = await cliente.pagina({ desde: d.hasta, hasta: d.hasta, pagina: 1 });
      await guardarEjecutivos(bd, directorio, d.marca);
      const esferas = [...new Set(directorio.ejecutivos.datos.map((e) => e.grupo).filter((g): g is string => !!g))].sort();
      await bd`
        update conexion set usuario = ${directorio.usuario.nombre}, rol = ${directorio.usuario.rol}, problema = null,
          esferas = ${esferas}`;

      const fila = await bd<VentanaPendiente[]>`
        select id, desde::text, hasta::text, con_notas from descarga_ventanas
        where descarga_id = ${d.id} and estado = 'pendiente' order by id`;
      let siguiente = 0;
      let fallasSeguidas = 0;
      let alto: "cancelada" | "parando" | undefined;
      let fatal: unknown;

      const debeParar = async () => {
        if (fatal || alto) return true;
        if (this.#parando) alto = "parando";
        else {
          const [x] = await bd<{ cancelar: boolean }[]>`select cancelar from descargas where id = ${d.id}`;
          if (!x || x.cancelar) alto = "cancelada";
        }
        return alto !== undefined;
      };

      const obrero = async () => {
        for (let v = fila[siguiente++]; v; v = fila[siguiente++]) {
          try {
            const conteo = await this.#bajarVentana(cliente, d, v, debeParar);
            if (!conteo) return;
            fallasSeguidas = 0;
            await bd`
              update descarga_ventanas set estado = 'lista', error = null, terminado_en = now(), contactos = ${conteo.contactos},
                cotizaciones = ${conteo.cotizaciones}, seguimientos = ${conteo.seguimientos}, pedidos = ${conteo.pedidos}
              where id = ${v.id}`;
          } catch (error) {
            if (!(error instanceof LimenkaNoDisponible)) {
              fatal ??= error;
              return;
            }
            await bd`update descarga_ventanas set estado = 'fallida', error = ${error.message}, terminado_en = now() where id = ${v.id}`;
            if (++fallasSeguidas >= FALLAS_SEGUIDAS_MAX) {
              fatal ??= new LimenkaNoDisponible(`Se detuvo tras ${FALLAS_SEGUIDAS_MAX} fallas seguidas. ${error.message}`);
              return;
            }
          } finally {
            await anotarConsultas();
          }
        }
      };
      await Promise.all(Array.from({ length: this.#o.simultaneas }, obrero));

      if (fatal) throw fatal;
      if (alto === "parando") return;
      if (alto === "cancelada") {
        await bd`update descargas set estado = 'cancelada', terminado_en = now() where id = ${d.id}`;
        return;
      }
      const [r] = await bd<{ fallidas: number }[]>`
        select count(*)::int as fallidas from descarga_ventanas where descarga_id = ${d.id} and estado = 'fallida'`;
      if (r!.fallidas > 0) {
        await bd`
          update descargas set estado = 'con_fallas', terminado_en = now(),
            error = ${`${r!.fallidas === 1 ? "Un periodo no se pudo" : `${r!.fallidas} periodos no se pudieron`} descargar.`}
          where id = ${d.id}`;
        return;
      }
      const ausentes = await this.#marcarAusentes(d, esferas);
      await bd`update descargas set estado = 'terminada', ausentes = ${ausentes}, terminado_en = now() where id = ${d.id}`;
    } finally {
      await anotarConsultas();
    }
  }

  async #bajarVentana(
    cliente: ClienteLimenka, d: Descarga, v: VentanaPendiente, debeParar: () => Promise<boolean>,
  ): Promise<Conteo | null> {
    const total: Conteo = { contactos: 0, cotizaciones: 0, seguimientos: 0, pedidos: 0 };
    for (let n = 1; n <= PAGINAS_MAX; n++) {
      if (await debeParar()) return null;
      const p = await cliente.pagina({ desde: v.desde, hasta: v.hasta, pagina: n });
      const c = await guardarPagina(this.#o.bd, p, v.con_notas, d.marca);
      for (const k of Object.keys(total) as (keyof Conteo)[]) total[k] += c[k];
      if (!(p.contactos.hay_mas || p.cotizaciones.hay_mas || p.pedidos.hay_mas || (v.con_notas && p.seguimientos.hay_mas))) return total;
    }
    throw new LimenkaNoDisponible(`El periodo ${v.desde} a ${v.hasta} pasó de ${PAGINAS_MAX} páginas.`);
  }

  /**
   * Lo que estaba en el periodo y esta descarga completa ya no trajo. Se marca,
   * no se borra. Solo en esferas que el token ve hoy: perder acceso a una
   * esfera no significa que sus registros desaparecieron. Las orillas se
   * recortan 2 horas para no depender del horario de verano de años anteriores.
   */
  async #marcarAusentes(d: Descarga, esferas: string[]): Promise<number> {
    const { bd } = this.#o;
    if (!esferas.length) return 0;
    const [n] = await bd<{ desde: string | null }[]>`
      select min(desde)::text as desde from descarga_ventanas where descarga_id = ${d.id} and con_notas`;
    let total = 0;
    for (const [tabla, columna, desde] of [
      ["contactos", "creado_en", d.desde], ["cotizaciones", "fecha", d.desde],
      ["pedidos", "creado_en", d.desde], ["seguimientos", "fecha", n?.desde ?? null],
    ] as const) {
      if (!desde) continue;
      const r = await bd`
        update ${bd(tabla)} set ausente = true
        where not ausente and visto_en < ${d.marca}::timestamptz and esfera = any(${esferas}::text[])
          and ${bd(columna)} >= (${desde}::date::timestamp at time zone 'America/Mexico_City') + interval '2 hours'
          and ${bd(columna)} < ((${d.hasta}::date + 1)::timestamp at time zone 'America/Mexico_City') - interval '2 hours'`;
      total += r.count;
    }
    return total;
  }
}
