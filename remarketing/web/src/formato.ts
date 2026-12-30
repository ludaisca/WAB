const ZONA = "America/Mexico_City";
const N = new Intl.NumberFormat("es-MX");
const COMPACTO = new Intl.NumberFormat("es-MX", { notation: "compact", maximumFractionDigits: 1 });
const DIA = new Intl.DateTimeFormat("es-MX", { timeZone: ZONA, day: "numeric", month: "short", year: "numeric" });
const DIA_HORA = new Intl.DateTimeFormat("es-MX", { timeZone: ZONA, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const CALENDARIO = new Intl.DateTimeFormat("es-MX", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
const MES = new Intl.DateTimeFormat("es-MX", { timeZone: "UTC", month: "long", year: "numeric" });

export const numero = (n: number) => N.format(n);
export const compacto = (n: number) => (n < 1000 ? N.format(n) : COMPACTO.format(n).replace(/\s/g, ""));
export const fecha = (iso: string | null) => (iso ? DIA.format(new Date(iso)) : "—");
export const fechaHora = (iso: string | null) => (iso ? DIA_HORA.format(new Date(iso)) : "—");
/** Un día de calendario ("2026-12-30"), sin zona horaria. */
export const diaCalendario = (dia: string) => CALENDARIO.format(new Date(`${dia}T00:00:00Z`));
export const nombreMes = (mes: string) => {
  const t = MES.format(new Date(`${mes}-01T00:00:00Z`));
  return t.charAt(0).toUpperCase() + t.slice(1);
};
export const diasDelMes = (mes: string) => new Date(Date.UTC(Number(mes.slice(0, 4)), Number(mes.slice(5, 7)), 0)).getUTCDate();

export function sumarDias(dia: string, dias: number): string {
  const d = new Date(`${dia}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

export function duracion(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "menos de 1 min";
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

export function telefono(t: string | null): string {
  const d = (t ?? "").replace(/\D/g, "");
  if (d.length !== 10) return t || "—";
  // Solo CDMX, Guadalajara y Monterrey tienen lada de dos dígitos.
  return /^(55|56|33|81)/.test(d) ? `${d.slice(0, 2)} ${d.slice(2, 6)} ${d.slice(6)}` : `${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`;
}

/** Limenka guarda nombres y esferas en minúsculas o mayúsculas sin orden. */
export function titulo(t: string | null | undefined): string {
  if (!t) return "—";
  const limpio = t.replace(/\s+/g, " ").trim();
  if (limpio !== limpio.toLowerCase() && limpio !== limpio.toUpperCase()) return limpio;
  return limpio.toLowerCase().replace(/(^|[\s(/.-])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase());
}
export const frase = (t: string | null | undefined): string => {
  if (!t) return "—";
  const limpio = t.trim();
  const base = limpio === limpio.toUpperCase() ? limpio.toLowerCase() : limpio;
  return base.charAt(0).toUpperCase() + base.slice(1);
};
