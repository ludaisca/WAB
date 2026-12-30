import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// Imita GET /agents/datos-comerciales con datos inventados: mismas secciones,
// mismos filtros por fecha, misma paginación y mismos errores.
type Fila = Record<string, unknown>;
export interface Datos { contactos: Fila[]; cotizaciones: Fila[]; seguimientos: Fila[]; pedidos: Fila[]; ejecutivos: Fila[] }

const FECHA: Record<string, string | null> = {
  contactos: "createdAt", cotizaciones: "fecha_cotizacion", seguimientos: "fecha", pedidos: "createdAt", ejecutivos: null,
};
const enMexico = (iso: string) => new Date(Date.parse(iso) - 6 * 3_600_000).toISOString().slice(0, 10);

export class LimenkaFalso {
  datos: Datos;
  token = "token-de-prueba-0123456789";
  consultas = 0;
  simultaneasMax = 0;
  demora = 0;
  /** Devuelve un estado HTTP para fallar a propósito, o undefined para responder bien. */
  falla: (q: URLSearchParams) => number | undefined = () => undefined;
  #vivas = 0;
  #servidor: Server;

  constructor(datos: Datos) {
    this.datos = datos;
    this.#servidor = createServer((req, res) => {
      void (async () => {
        this.consultas++;
        this.simultaneasMax = Math.max(this.simultaneasMax, ++this.#vivas);
        const responder = (estado: number, cuerpo: unknown) => {
          this.#vivas--;
          res.writeHead(estado, { "content-type": "application/json" }).end(JSON.stringify(cuerpo));
        };
        if (this.demora) await new Promise((r) => setTimeout(r, this.demora));
        const url = new URL(req.url ?? "/", "http://x");
        if (req.headers.authorization !== `Bearer ${this.token}`) return responder(401, { message: "No autorizado" });
        const estado = this.falla(url.searchParams);
        if (estado) return responder(estado, { message: "falla de prueba" });
        const desde = url.searchParams.get("desde")!;
        const hasta = url.searchParams.get("hasta")!;
        const limite = Number(url.searchParams.get("limit"));
        const pagina = Number(url.searchParams.get("page"));
        if (!(limite >= 1 && limite <= 500)) return responder(400, { message: "'limit' debe ser un entero entre 1 y 500." });
        const seccion = (nombre: keyof Datos) => {
          const campo = FECHA[nombre];
          const todas = this.datos[nombre].filter((f) => {
            if (!campo) return true;
            const d = enMexico(f[campo] as string);
            return d >= desde && d <= hasta;
          });
          if (campo) todas.sort((a, b) => String(b[campo]).localeCompare(String(a[campo])));
          return { page: pagina, limit: limite, hay_mas: todas.length > pagina * limite, datos: todas.slice((pagina - 1) * limite, pagina * limite) };
        };
        responder(200, {
          usuario: { id: "u1", nombre: "Usuario de prueba", rol: "director" }, filtros: { desde, hasta },
          contactos: seccion("contactos"), cotizaciones: seccion("cotizaciones"), seguimientos: seccion("seguimientos"),
          pedidos: seccion("pedidos"), ejecutivos: seccion("ejecutivos"),
        });
      })();
    });
  }

  async abrir(): Promise<string> {
    await new Promise<void>((r) => this.#servidor.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.#servidor.address() as AddressInfo).port}`;
  }

  async cerrar(): Promise<void> {
    this.#servidor.closeAllConnections();
    await new Promise((r) => this.#servidor.close(r));
  }
}

const ESFERAS = ["esfera norte", "esfera sur"];
const quien = (i: number) => ({ ejecutivoId: `e${i % 4}`, ejecutivo: `ejecutivo ${i % 4}`, grupoId: `g${i % 2}`, grupo: ESFERAS[i % 2] });

/** Datos inventados repartidos de forma pareja entre dos fechas. */
export function inventar(desde: string, hasta: string, n: { contactos: number; seguimientos: number }): Datos {
  const a = Date.parse(`${desde}T18:00:00Z`);
  const b = Date.parse(`${hasta}T18:00:00Z`);
  const cuando = (i: number, total: number) => new Date(a + ((b - a) * i) / Math.max(1, total - 1)).toISOString();
  const cotizaciones = Math.floor(n.contactos / 2);
  const pedidos = Math.floor(n.contactos / 10);
  return {
    contactos: Array.from({ length: n.contactos }, (_, i) => ({
      id: `c${i}`, fullname: `Persona ${i}`, phone: `55${String(10_000_000 + i)}`, optionalphone: "", isclient: i % 10 === 0, isoportunity: i % 2 === 0,
      phaseId: "f1", fase: i % 3 ? "contactado" : "Inactivo", categoryId: "k1", categoria: i % 2 ? "ARCO EN C" : "COLPOSCOPIO", clienttype: "Doctor",
      createdAt: cuando(i, n.contactos), linea: null, ...quien(i),
    })),
    cotizaciones: Array.from({ length: cotizaciones }, (_, i) => ({
      oportunidad_id: `q${i}`, prospecto_id: `c${i * 2}`, folio: `COT-${i}`, phaseId: null, fase: i % 5 ? "cotizado" : null, categorias: ["ARCO EN C"], skus: ["ARC-1"],
      productos: [{ sku: "ARC-1", producto: "Arco de prueba", categoria: "ARCO EN C", cantidad: 1 }], fecha_cotizacion: cuando(i, cotizaciones),
      iscloseout: false, descartada: false, current_status: "no_asignado", ...quien(i),
    })),
    seguimientos: Array.from({ length: n.seguimientos }, (_, i) => ({
      id: `s${i}`, prospectId: `c${i % n.contactos}`, opportunityId: null, fecha: cuando(i, n.seguimientos), canal: i % 2 ? "Llamada" : "Whatsapp", estatus: 1,
      motivo: "Llamada", observaciones: `nota\u0000 ${i}`, ...quien(i),
    })),
    pedidos: Array.from({ length: pedidos }, (_, i) => ({
      id: `p${i}`, folio: `PED-${i}`, prospectId: `c${i}`, opportunityId: `q${i}`, estatus: "Aprobado", estatus_salida: "entregado", canceled: false, isdemo: i % 2 === 0,
      createdAt: cuando(i, pedidos), approvedAt: null, categorias_compradas: ["ARCO EN C"], skus: ["ARC-1"], ...quien(i),
    })),
    ejecutivos: Array.from({ length: 4 }, (_, i) => ({ id: `e${i}`, fullname: `ejecutivo ${i}`, rol: "ejecutivo", isactive: true, grupoId: `g${i % 2}`, grupo: ESFERAS[i % 2] })),
  };
}
