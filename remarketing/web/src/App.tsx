import { type FormEvent, type MouseEvent, type ReactNode, useEffect, useState } from "react";
import { api, ErrorApi, SESION_TERMINADA } from "./api";
import { Datos } from "./Datos";
import { Descargas } from "./Descargas";
import { ir, useRuta } from "./ruta";

export function App() {
  const [sesion, setSesion] = useState<"revisando" | "activa" | "cerrada">("revisando");
  const { camino } = useRuta();

  useEffect(() => {
    api<{ activa: boolean }>("/sesion").then((s) => setSesion(s.activa ? "activa" : "cerrada"), () => setSesion("cerrada"));
    const terminada = () => setSesion("cerrada");
    window.addEventListener(SESION_TERMINADA, terminada);
    return () => window.removeEventListener(SESION_TERMINADA, terminada);
  }, []);

  if (sesion === "revisando") return null;
  if (sesion === "cerrada") return <Entrar alEntrar={() => setSesion("activa")} />;

  const enDatos = camino.startsWith("/datos");
  return (
    <>
      <header className="barra">
        <span className="marca">Remarketing</span>
        <nav aria-label="Secciones">
          <Enlace a="/" actual={!enDatos}>Descarga</Enlace>
          <Enlace a="/datos/contactos" actual={enDatos}>Datos</Enlace>
        </nav>
        <button
          className="boton callado"
          onClick={() => void api("/sesion", { metodo: "DELETE" }).then(() => setSesion("cerrada"), () => {})}
        >
          Salir
        </button>
      </header>
      <main>{enDatos ? <Datos /> : <Descargas />}</main>
    </>
  );
}

export function Enlace({ a, actual, children, className }: { a: string; actual?: boolean; children: ReactNode; className?: string }) {
  return (
    <a
      href={a}
      className={className}
      aria-current={actual ? "page" : undefined}
      onClick={(e: MouseEvent) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        ir(a);
      }}
    >
      {children}
    </a>
  );
}

function Entrar({ alEntrar }: { alEntrar: () => void }) {
  const [error, setError] = useState("");
  const [enviando, setEnviando] = useState(false);

  async function enviar(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    setEnviando(true);
    setError("");
    try {
      await api("/sesion", { metodo: "POST", cuerpo: { usuario: d.get("usuario"), clave: d.get("clave") } });
      alEntrar();
    } catch (err) {
      setError(err instanceof ErrorApi ? err.message : "No se pudo entrar.");
      setEnviando(false);
    }
  }

  return (
    <main className="entrar">
      <form onSubmit={(e) => void enviar(e)}>
        <h1>Remarketing</h1>
        <label className="campo">
          <span>Usuario</span>
          <input name="usuario" autoComplete="username" autoCapitalize="none" required autoFocus />
        </label>
        <label className="campo">
          <span>Contraseña</span>
          <input name="clave" type="password" autoComplete="current-password" required />
        </label>
        {error && <p className="aviso error" role="alert">{error}</p>}
        <button className="boton principal" disabled={enviando}>{enviando ? "Entrando…" : "Entrar"}</button>
      </form>
    </main>
  );
}
