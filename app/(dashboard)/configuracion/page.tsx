"use client";

import { useState, useEffect, useCallback } from "react";
import { useSession } from "next-auth/react";
import { User, Lock, CalendarDays, Brain, Users, FileSpreadsheet, ExternalLink, RefreshCw, Unlink, DatabaseBackup, PlugZap, Send } from "lucide-react";
import { Card, CardTitle, CardBody } from "@/app/components/ui/card";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { PasswordInput } from "@/app/components/ui/password-input";
import { PasswordStrength } from "@/app/components/ui/password-strength";
import { FormField } from "@/app/components/ui/form-field";
import { Banner } from "@/app/components/ui/banner";
import { Badge } from "@/app/components/ui/badge";
import { Switch } from "@/app/components/ui/switch";
import { PageHeader } from "@/app/components/ui/page-header";
import { SectionHeader } from "@/app/components/ui/section-header";
import { ConfirmDialog } from "@/app/components/ui/confirm-dialog";
import { useToast } from "@/app/components/ui/toast";
import { RespuestasRapidasSection } from "./_respuestas-rapidas";
import { ARCHIVED } from "@/lib/archived-features";
import { formatDate, formatDateTime } from "@/lib/timezone";

interface GoogleSheetsStatus {
  connected: boolean;
  googleEmail?: string;
  spreadsheetId?: string;
  lastSyncedAt?: string | null;
  lastSyncError?: string | null;
  enabled?: boolean;
  envConfigured?: boolean;
}

export default function SettingsPage() {
  const { data: session, update } = useSession();
  const { success, error: toastError } = useToast();

  const user = session?.user;
  const name = user?.name ?? "Usuario";
  const email = user?.email ?? "";
  const initials = name.slice(0, 2).toUpperCase();

  const [newName, setNewName] = useState(name);

  // useSession() arranca con user undefined mientras carga — el useState de
  // arriba solo captura ese valor en el PRIMER render, así que sin este
  // efecto el campo se quedaba pegado en el fallback "Usuario" para siempre
  // (incluso después de que el resto de la página ya mostraba el nombre
  // real arriba, en la tarjeta de perfil). "Guardar nombre" sobrescribía
  // entonces el nombre real con el string genérico "Usuario" si el usuario
  // no se daba cuenta antes de guardar.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrates local editable state once session.user.name resolves async (see comment above)
    if (user?.name) setNewName(user.name);
  }, [user?.name]);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [saving, setSaving] = useState(false);

  const [savingName, setSavingName] = useState(false);
  const [allowRegistration, setAllowRegistration] = useState(true);
  const [systemLoading, setSystemLoading] = useState(false);

  const isAdmin = session?.user?.role === "admin";

  useEffect(() => {
    if (!isAdmin) return;
    fetch("/api/configuracion/sistema")
      .then((r) => r.json())
      .then((d) => {
        if (d.allowRegistration !== undefined) {
          setAllowRegistration(d.allowRegistration);
        }
      })
      .catch(() => toastError("Error al cargar configuración"));
  }, [isAdmin, toastError]);

  const [googleStatus, setGoogleStatus] = useState<GoogleSheetsStatus>({ connected: false });
  const [loadingGoogleStatus, setLoadingGoogleStatus] = useState(true);
  const [syncingNow, setSyncingNow] = useState(false);
  const [disconnectConfirmOpen, setDisconnectConfirmOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const fetchGoogleStatus = useCallback(() => {
    setLoadingGoogleStatus(true);
    fetch("/api/integrations/google-sheets/status")
      .then((r) => r.json())
      .then((d) => setGoogleStatus(d))
      .catch(() => toastError("Error al cargar el estado de Google Sheets"))
      .finally(() => setLoadingGoogleStatus(false));
  }, [toastError]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch-on-mount; fetchGoogleStatus también se usa para refrescar manualmente
    fetchGoogleStatus();
    // Lectura directa de window.location en vez de useSearchParams para no
    // tener que envolver esta página en Suspense (regla del proyecto para
    // páginas que sí usan ese hook) — aquí solo necesitamos leerlo una vez
    // al montar, tras volver del flujo OAuth.
    const params = new URLSearchParams(window.location.search);
    if (params.get("google_connected") === "1") {
      success("Cuenta de Google conectada correctamente");
      window.history.replaceState({}, "", window.location.pathname);
    } else if (params.get("google_error")) {
      const reason = params.get("google_error");
      toastError(
        reason === "denied"
          ? "Cancelaste la conexión con Google"
          : "No se pudo conectar con Google, intenta de nuevo"
      );
      window.history.replaceState({}, "", window.location.pathname);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- solo al montar, para leer el retorno del OAuth una sola vez
  }, []);

  async function handleSyncNow() {
    setSyncingNow(true);
    try {
      const res = await fetch("/api/integrations/google-sheets/sync-now", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Error al sincronizar");
      success("Sincronización completada");
      fetchGoogleStatus();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Error al sincronizar");
    } finally {
      setSyncingNow(false);
    }
  }

  async function handleDisconnect() {
    setDisconnecting(true);
    try {
      const res = await fetch("/api/integrations/google-sheets/disconnect", { method: "POST" });
      if (!res.ok) throw new Error("Error al desconectar");
      success("Cuenta de Google desconectada");
      setDisconnectConfirmOpen(false);
      fetchGoogleStatus();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Error al desconectar");
    } finally {
      setDisconnecting(false);
    }
  }

  const createdAt = (session?.user as { createdAt?: string })?.createdAt;

  async function handleSaveName() {
    if (!newName.trim()) return;
    setSavingName(true);
    try {
      const res = await fetch("/api/auth/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newName }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Error al guardar");
      }
      await update();
      success("Nombre actualizado");
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Error");
    } finally {
      setSavingName(false);
    }
  }

  async function handleSavePassword() {
    setPasswordError("");

    if (!currentPassword) {
      setPasswordError("Ingresa tu contraseña actual");
      return;
    }
    if (!newPassword || newPassword.length < 8) {
      setPasswordError("La nueva contraseña debe tener al menos 8 caracteres");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError("Las contraseñas no coinciden");
      return;
    }

    setSaving(true);
    try {
      const res = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword, confirmPassword }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "Error al cambiar contraseña");
      }

      success("Contraseña actualizada correctamente");
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Error al cambiar contraseña");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6 max-w-2xl mx-auto">
      <PageHeader title="Configuración" description="Administra tu cuenta y preferencias." />

      <div className="space-y-4">
        <SectionHeader eyebrow="Tu cuenta" title="Perfil" />

        <Card>
          <div className="flex items-center gap-4">
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-accent text-on-accent font-bold text-xl shrink-0 select-none">
              {initials}
            </div>
            <div>
              <h2 className="text-lg font-semibold">{name}</h2>
              <p className="text-sm text-muted-darker">{email}</p>
              <div className="flex items-center gap-2 mt-1.5">
                <Badge tone="info" size="sm">{user?.role === "user" ? "Usuario" : user?.role}</Badge>
                <span className="text-xs text-muted-darker flex items-center gap-1">
                  <CalendarDays size={11} />
                  Miembro desde {formatDate(createdAt ?? new Date(), { year: "numeric", month: "long" })}
                </span>
              </div>
            </div>
          </div>
        </Card>

        <Card>
          <CardBody>
            <div className="flex items-center gap-2 mb-6">
              <User size={16} className="text-accent" />
              <CardTitle>Cuenta</CardTitle>
            </div>

            <div className="space-y-4">
              <FormField label="Nombre">
                {(id) => (
                  <Input
                    id={id}
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                )}
              </FormField>

              <Button size="sm" icon={User} onClick={handleSaveName} loading={savingName}>Guardar nombre</Button>
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardBody>
            <div className="flex items-center gap-2 mb-6">
              <Lock size={16} className="text-accent" />
              <CardTitle>Cambiar contraseña</CardTitle>
            </div>

            {passwordError && (
              <Banner tone="danger" className="mb-4">{passwordError}</Banner>
            )}

            <div className="space-y-4">
              <FormField label="Contraseña actual" required>
                {(id) => (
                  <PasswordInput
                    id={id}
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="••••••••"
                    autoComplete="current-password"
                  />
                )}
              </FormField>

              <FormField label="Nueva contraseña" required>
                {(id) => (
                  <>
                    <PasswordInput
                      id={id}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="Mínimo 8 caracteres"
                      autoComplete="new-password"
                    />
                    <PasswordStrength password={newPassword} />
                  </>
                )}
              </FormField>

              <FormField label="Confirmar nueva contraseña" required>
                {(id) => (
                  <PasswordInput
                    id={id}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repite la contraseña"
                    autoComplete="new-password"
                  />
                )}
              </FormField>

              <Button size="sm" icon={Lock} onClick={handleSavePassword} loading={saving}>
                Cambiar contraseña
              </Button>
            </div>
          </CardBody>
        </Card>
      </div>

      <div className="space-y-4">
        <SectionHeader eyebrow="Conectores" title="Integraciones y automatización" />

          {isAdmin && (
            <Card>
              <CardBody>
                <div className="flex items-center gap-2 mb-4">
                  <Brain size={16} className="text-accent" />
                  <CardTitle>Inteligencia Artificial</CardTitle>
                </div>
                <p className="text-sm text-muted-darker mb-4">
                  Configura la API key de Google Gemini y el modelo por defecto de los bots IA, RAG y embeddings.
                </p>
                <Button href="/configuracion/ia" variant="secondary" size="sm" icon={Brain}>
                  Configurar IA
                </Button>
              </CardBody>
            </Card>
          )}

          {isAdmin && (
            <Card>
              <CardBody>
                <div className="flex items-center gap-2 mb-4">
                  <DatabaseBackup size={16} className="text-accent" />
                  <CardTitle>Backups y restauración</CardTitle>
                </div>
                <p className="text-sm text-muted-darker mb-4">
                  Respalda toda la información del sistema (base de datos + medios) o restaura un respaldo para migrar
                  entre servidores.
                </p>
                <Button href="/configuracion/backups" variant="secondary" size="sm" icon={DatabaseBackup}>
                  Administrar backups
                </Button>
              </CardBody>
            </Card>
          )}

          {isAdmin && (
            <Card>
              <CardBody>
                <div className="flex items-center gap-2 mb-4">
                  <PlugZap size={16} className="text-accent" />
                  <CardTitle>API de Meta</CardTitle>
                </div>
                <p className="text-sm text-muted-darker mb-4">
                  Elige la versión del Graph API con la que el sistema habla con WhatsApp y pruébala antes de aplicarla.
                </p>
                <Button href="/configuracion/meta-api" variant="secondary" size="sm" icon={PlugZap}>
                  Configurar API de Meta
                </Button>
              </CardBody>
            </Card>
          )}

          {isAdmin && (
            <Card>
              <CardBody>
                <div className="flex items-center gap-2 mb-4">
                  <Send size={16} className="text-accent" />
                  <CardTitle>Envío de leads a Colibly</CardTitle>
                </div>
                <p className="text-sm text-muted-darker mb-4">
                  Manda automáticamente los leads calificados como oportunidad o prioridad alta a Colibly y les escribe
                  por WhatsApp desde ahí.
                </p>
                <Button href="/configuracion/colibly" variant="secondary" size="sm" icon={Send}>
                  Configurar envío a Colibly
                </Button>
              </CardBody>
            </Card>
          )}

          {!ARCHIVED.respuestasRapidas && <RespuestasRapidasSection />}

          <Card>
            <CardBody>
              <div className="flex items-center gap-2 mb-4">
                <FileSpreadsheet size={16} className="text-accent" />
                <CardTitle>Google Sheets</CardTitle>
              </div>
              <p className="text-sm text-muted-darker mb-4">
                Sincroniza automáticamente los reportes que configures a tus hojas de Google, cada 15 minutos.
              </p>

              {!loadingGoogleStatus && !googleStatus.connected && (
                <Button
                  size="sm"
                  icon={FileSpreadsheet}
                  onClick={() => { window.location.href = "/api/integrations/google-sheets/connect"; }}
                >
                  Conectar con Google
                </Button>
              )}

              {!loadingGoogleStatus && googleStatus.connected && (
                <div className="space-y-3">
                  {googleStatus.envConfigured === false ? (
                    <>
                      <Banner tone="warning">
                        La cuenta está vinculada pero faltan las credenciales de Google en el servidor
                        (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_OAUTH_REDIRECT_URI). La sincronización no
                        puede ejecutarse hasta configurarlas.
                      </Banner>
                      <p className="text-sm text-muted-darker">
                        Vinculada como <span className="font-medium">{googleStatus.googleEmail}</span>
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button size="sm" variant="danger" icon={Unlink} onClick={() => setDisconnectConfirmOpen(true)}>
                          Desconectar
                        </Button>
                      </div>
                    </>
                  ) : (
                    <>
                      {googleStatus.lastSyncError && (
                        <Banner tone="danger">{googleStatus.lastSyncError}</Banner>
                      )}
                      {!googleStatus.enabled && !googleStatus.lastSyncError && (
                        <Banner tone="warning">
                          La cuenta está desconectada. Vuelve a conectar para reanudar las exportaciones.
                        </Banner>
                      )}
                      <p className="text-sm text-foreground">
                        {googleStatus.enabled ? "Conectado como" : "Cuenta vinculada"}:{" "}
                        <span className="font-medium">{googleStatus.googleEmail}</span>
                      </p>
                      <p className="text-xs text-muted-darker">
                        Última sincronización:{" "}
                        {googleStatus.lastSyncedAt
                          ? formatDateTime(googleStatus.lastSyncedAt)
                          : "Nunca"}
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button size="sm" icon={FileSpreadsheet} href="/configuracion/exportaciones">
                          Administrar exportaciones
                        </Button>
                        {googleStatus.spreadsheetId && (
                          <Button
                            size="sm"
                            variant="secondary"
                            icon={ExternalLink}
                            href={`https://docs.google.com/spreadsheets/d/${googleStatus.spreadsheetId}`}
                            external
                          >
                            Abrir hoja
                          </Button>
                        )}
                        {googleStatus.enabled ? (
                          <>
                            <Button size="sm" variant="secondary" icon={RefreshCw} onClick={handleSyncNow} loading={syncingNow}>
                              Sincronizar ahora
                            </Button>
                            <Button size="sm" variant="danger" icon={Unlink} onClick={() => setDisconnectConfirmOpen(true)}>
                              Desconectar
                            </Button>
                          </>
                        ) : (
                          <Button
                            size="sm"
                            icon={FileSpreadsheet}
                            onClick={() => { window.location.href = "/api/integrations/google-sheets/connect"; }}
                          >
                            Reconectar Google
                          </Button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </CardBody>
          </Card>
      </div>

      <ConfirmDialog
        open={disconnectConfirmOpen}
        onClose={() => setDisconnectConfirmOpen(false)}
        onConfirm={handleDisconnect}
        title="¿Desconectar Google Sheets?"
        description="Se detendrá la sincronización automática. Podrás volver a conectar tu cuenta cuando quieras."
        confirmLabel="Desconectar"
        tone="danger"
        loading={disconnecting}
      />

      {isAdmin && (
        <div className="space-y-4">
          <SectionHeader eyebrow="Administración" title="Sistema" />

          <Card>
            <CardBody>
              <div className="flex items-center gap-2 mb-4">
                <Users size={16} className="text-accent" />
                <CardTitle>Acceso</CardTitle>
              </div>
              <div className="space-y-4">
                <div className="flex items-center justify-between py-1">
                  <div>
                    <p className="text-sm font-medium text-foreground">Registro libre</p>
                    <p className="text-xs text-muted-darker">Permitir que cualquier persona se registre desde /register</p>
                  </div>
                  <Switch
                    checked={allowRegistration}
                    disabled={systemLoading}
                    onCheckedChange={async (v) => {
                      setAllowRegistration(v);
                      setSystemLoading(true);
                      try {
                        const res = await fetch("/api/configuracion/sistema", {
                          method: "PATCH",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ allowRegistration: v }),
                        });
                        if (!res.ok) {
                          setAllowRegistration(!v);
                          toastError("Error al actualizar");
                        } else {
                          success(v ? "Registro libre activado" : "Registro libre desactivado");
                        }
                      } catch {
                        setAllowRegistration(!v);
                        toastError("Error al actualizar");
                      } finally {
                        setSystemLoading(false);
                      }
                    }}
                  />
                </div>
              </div>
            </CardBody>
          </Card>
        </div>
      )}
    </div>
  );
}
