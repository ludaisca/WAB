import { useCallback, useSyncExternalStore } from "react";

const CAMBIO = "cambio-de-ruta";
const suscribir = (f: () => void) => {
  window.addEventListener("popstate", f);
  window.addEventListener(CAMBIO, f);
  return () => {
    window.removeEventListener("popstate", f);
    window.removeEventListener(CAMBIO, f);
  };
};

export function ir(destino: string, reemplazar = false): void {
  if (destino === location.pathname + location.search) return;
  history[reemplazar ? "replaceState" : "pushState"](null, "", destino);
  window.dispatchEvent(new Event(CAMBIO));
}

export function useRuta(): { camino: string; consulta: URLSearchParams } {
  const direccion = useSyncExternalStore(suscribir, useCallback(() => location.pathname + location.search, []));
  const url = new URL(direccion, location.origin);
  return { camino: url.pathname, consulta: url.searchParams };
}
