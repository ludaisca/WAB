"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, PlugZap, Play, Plus, RefreshCw, RotateCcw, Save, Send, Trash2 } from "lucide-react";
import { Card, CardBody, CardFooter, CardTitle } from "@/app/components/ui/card";
import { Button } from "@/app/components/ui/button";
import { Badge } from "@/app/components/ui/badge";
import { Banner } from "@/app/components/ui/banner";
import { Select } from "@/app/components/ui/select";
import { Input } from "@/app/components/ui/input";
import { Textarea } from "@/app/components/ui/textarea";
import { SearchableSelect } from "@/app/components/ui/searchable-select";
import { PasswordInput } from "@/app/components/ui/password-input";
import { Checkbox } from "@/app/components/ui/checkbox";
import { Switch } from "@/app/components/ui/switch";
import { MultiSelect } from "@/app/components/ui/multi-select";
import { FormField } from "@/app/components/ui/form-field";
import { PageHeader } from "@/app/components/ui/page-header";
import { SectionHeader } from "@/app/components/ui/section-header";
import { Table, type TableColumn } from "@/app/components/ui/table";
import { Pagination } from "@/app/components/ui/pagination";
import { SkeletonDetail } from "@/app/components/ui/skeleton";
import { useToast } from "@/app/components/ui/toast";
import { formatDateTime } from "@/lib/timezone";
import {
  COLIBLY_LABELS,
  LABEL_TEXT,
  DEFAULT_MESSAGE_TEXT,
  MESSAGE_TEXT_MAX,
  RECIPIENT_MODES_QR,
  RECIPIENT_MODES_TEMPLATE,
  TEXT_VARIABLES,
  VALUE_SOURCES,
  MAX_EXECUTIVES,
  isQrChannel,
  type Executive,
  type RecipientMode,
  type TemplateValues,
  type ValueSource,
} from "@/lib/colibly/shared";
import type { ColiblyChannel, ColiblyTemplate } from "@/lib/colibly/client";

interface Integration {
  enabled: boolean;
  hasApiKey: boolean;
  apiKey: string | null;
  organizationName: string | null;
  channelId: string | null;
  channelName: string | null;
  channelKind: string | null;
  recipientMode: RecipientMode;
  fixedPhone: string | null;
  conversationId: string | null;
  conversationName: string | null;
  messageText: string | null;
  executives: Executive[];
  executiveCursor: number;
  templateName: string | null;
  templateLanguage: string | null;
  templateValues: TemplateValues;
  labels: string[];
  accountIds: string[];
  scorerIds: string[];
  activatedAt: string | null;
  includeExisting: boolean;
  lastRunAt: string | null;
  lastError: string | null;
}

interface ConversationOption {
  id: string;
  label: string;
  isGroup: boolean;
}

interface Catalog {
  organization: { id: string; name: string };
  keyName: string;
  access: string;
  missingScopes: string[];
  channels: ColiblyChannel[];
  templates: ColiblyTemplate[];
}

interface PushRow {
  id: string;
  chatId: string;
  accountId: string;
  leadName: string;
  accountName: string;
  phone: string;
  label: string;
  score: number;
  status: "SENT" | "FAILED" | "PENDING";
  attempts: number;
  retryable: boolean;
  error: string | null;
  messageSent: boolean;
  executiveName: string | null;
  createdAt: string;
  sentAt: string | null;
}

type Stats = Record<"SENT" | "FAILED" | "PENDING", number>;

const DEFAULTS: Integration = {
  enabled: false,
  hasApiKey: false,
  apiKey: null,
  organizationName: null,
  channelId: null,
  channelName: null,
  channelKind: null,
  recipientMode: "lead",
  fixedPhone: null,
  conversationId: null,
  conversationName: null,
  messageText: null,
  executives: [],
  executiveCursor: 0,
  templateName: null,
  templateLanguage: null,
  templateValues: {},
  labels: ["oportunidad", "prioridad_alta"],
  accountIds: [],
  scorerIds: [],
  activatedAt: null,
  includeExisting: false,
  lastRunAt: null,
  lastError: null,
};

const STATUS_BADGE: Record<PushRow["status"], { tone: "success" | "danger" | "warning"; text: string }> = {
  SENT: { tone: "success", text: "Enviado" },
  FAILED: { tone: "danger", text: "Error" },
  PENDING: { tone: "warning", text: "Pendiente" },
};

const KIND_TEXT: Record<string, string> = { api: "API", coexistence: "API + app", qr: "QR" };

function templateKey(t: Pick<ColiblyTemplate, "name" | "language">) {
  return `${t.name}::${t.language}`;
}

/** Sugerencia inicial: {{1}} = primer nombre, el resto texto fijo. */
function defaultMapping(fieldKey: string, index: number): { source: ValueSource; text?: string } {
  if (index === 0 && fieldKey.startsWith("body")) return { source: "first_name", text: "" };
  return { source: "fixed", text: "" };
}

async function jsonOrThrow<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || "Error de servidor");
  return data as T;
}

export function ColiblyView() {
  const { success, error: toastError } = useToast();
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<Integration>(DEFAULTS);
  const [saved, setSaved] = useState<Integration | null>(null);
  const [stats, setStats] = useState<Stats>({ SENT: 0, FAILED: 0, PENDING: 0 });
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [running, setRunning] = useState(false);
  const [testPhone, setTestPhone] = useState("");
  const [testConversationId, setTestConversationId] = useState("");
  const [conversations, setConversations] = useState<ConversationOption[]>([]);
  const [conversationsLoading, setConversationsLoading] = useState(false);
  const [conversationsError, setConversationsError] = useState<string | null>(null);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const [testing, setTesting] = useState(false);
  const [accounts, setAccounts] = useState<{ value: string; label: string }[]>([]);
  const [scorers, setScorers] = useState<{ value: string; label: string }[]>([]);

  const [pushes, setPushes] = useState<PushRow[]>([]);
  const [pushTotal, setPushTotal] = useState(0);
  const [pushPage, setPushPage] = useState(1);
  const [pushStatus, setPushStatus] = useState("");
  const [pushLoading, setPushLoading] = useState(true);
  const [pushError, setPushError] = useState<string | null>(null);

  const applyIntegration = useCallback((i: Integration | null, s?: Stats) => {
    const value = i ?? DEFAULTS;
    setForm(value);
    setSaved(i);
    setApiKeyInput(value.apiKey ?? "");
    if (s) setStats(s);
  }, []);

  const loadCatalog = useCallback(async (apiKey?: string) => {
    setCatalogError(null);
    const res = await fetch("/api/configuracion/colibly/catalog", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(apiKey ? { apiKey } : {}),
    });
    const data = await jsonOrThrow<Catalog>(res);
    setCatalog(data);
    return data;
  }, []);

  const loadConversations = useCallback(async (channelId: string) => {
    setConversationsLoading(true);
    setConversationsError(null);
    try {
      const data = await jsonOrThrow<{ items: ConversationOption[]; truncated: boolean }>(
        await fetch(`/api/configuracion/colibly/conversations?channelId=${encodeURIComponent(channelId)}`),
      );
      setConversations(data.items);
    } catch (err) {
      setConversations([]);
      setConversationsError(err instanceof Error ? err.message : "No se pudieron cargar las conversaciones");
    } finally {
      setConversationsLoading(false);
    }
  }, []);

  // Sin setState síncrono al inicio: se llama desde un efecto (regla
  // react-hooks/set-state-in-effect). El "cargando" lo prenden los handlers.
  const loadPushes = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ page: String(pushPage) });
      if (pushStatus) qs.set("status", pushStatus);
      const data = await jsonOrThrow<{ items: PushRow[]; total: number }>(
        await fetch(`/api/configuracion/colibly/pushes?${qs}`),
      );
      setPushes(data.items);
      setPushTotal(data.total);
      setPushError(null);
    } catch (err) {
      setPushError(err instanceof Error ? err.message : "Error al cargar el historial");
    } finally {
      setPushLoading(false);
    }
  }, [pushPage, pushStatus]);

  useEffect(() => {
    Promise.all([
      fetch("/api/configuracion/colibly").then((r) => jsonOrThrow<{ integration: Integration | null; stats: Stats }>(r)),
      fetch("/api/whatsapp/accounts").then((r) => r.json()),
      fetch("/api/whatsapp/lead-scorers").then((r) => r.json()),
    ])
      .then(async ([cfg, acc, sc]) => {
        applyIntegration(cfg.integration, cfg.stats);
        setAccounts((Array.isArray(acc) ? acc : []).map((a: { id: string; name: string }) => ({ value: a.id, label: a.name })));
        setScorers((Array.isArray(sc) ? sc : []).map((s: { id: string; name: string }) => ({ value: s.id, label: s.name })));
        if (cfg.integration?.hasApiKey) {
          await loadCatalog().catch((err) => setCatalogError(err instanceof Error ? err.message : "No se pudo consultar Colibly"));
          if (cfg.integration.channelId && isQrChannel(cfg.integration.channelKind)) {
            void loadConversations(cfg.integration.channelId);
          }
        }
      })
      .catch((err) => toastError(err instanceof Error ? err.message : "Error al cargar la configuración"))
      .finally(() => setLoading(false));
  }, [applyIntegration, loadCatalog, loadConversations, toastError]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch al montar y al cambiar página/filtro; loadPushes también se usa para refrescar a mano
    void loadPushes();
  }, [loadPushes]);

  const channels = catalog?.channels ?? [];
  const qr = isQrChannel(form.channelKind);
  const conversationOptions = useMemo(
    () => conversations.map((c) => ({ value: c.id, label: c.label })),
    [conversations],
  );
  const channelTemplates = useMemo(
    () => (catalog?.templates ?? []).filter((t) => !form.channelId || t.channelIds.includes(form.channelId)),
    [catalog, form.channelId],
  );
  const selectedTemplate = useMemo(
    () => channelTemplates.find((t) => t.name === form.templateName && (!form.templateLanguage || t.language === form.templateLanguage)) ?? null,
    [channelTemplates, form.templateName, form.templateLanguage],
  );

  const set = <K extends keyof Integration>(key: K, value: Integration[K]) => setForm((f) => ({ ...f, [key]: value }));

  async function connect() {
    const key = apiKeyInput.trim();
    if (!key) {
      toastError("Pega la llave de API de Colibly");
      return;
    }
    setConnecting(true);
    try {
      const changed = key !== saved?.apiKey;
      const cat = await loadCatalog(changed ? key : undefined);
      if (changed) {
        const data = await jsonOrThrow<{ integration: Integration; stats: Stats }>(
          await fetch("/api/configuracion/colibly", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ apiKey: key }),
          }),
        );
        setSaved(data.integration);
        setApiKeyInput(data.integration.apiKey ?? "");
        setForm((f) => ({ ...f, hasApiKey: true, organizationName: data.integration.organizationName, apiKey: data.integration.apiKey }));
      }
      success(`Conectado a Colibly: ${cat.organization.name}`);
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : "No se pudo conectar");
      toastError(err instanceof Error ? err.message : "No se pudo conectar");
    } finally {
      setConnecting(false);
    }
  }

  function pickChannel(channelId: string) {
    const ch = channels.find((c) => c.id === channelId);
    const kind = ch?.kind ?? null;
    setForm((f) => {
      const keep = (catalog?.templates ?? []).some((t) => t.name === f.templateName && t.channelIds.includes(channelId));
      const kindChanged = isQrChannel(kind) !== isQrChannel(f.channelKind);
      return {
        ...f,
        channelId: channelId || null,
        channelName: ch ? `${ch.name} (${ch.phone})` : null,
        channelKind: kind,
        // Las conversaciones son por número: al cambiar de número ya no aplican.
        conversationId: null,
        conversationName: null,
        ...(kindChanged ? { recipientMode: isQrChannel(kind) ? "conversation" : "lead" } : {}),
        ...(isQrChannel(kind) && !f.messageText ? { messageText: DEFAULT_MESSAGE_TEXT } : {}),
        ...(keep ? {} : { templateName: null, templateLanguage: null, templateValues: {} }),
      };
    });
    setConversations([]);
    setTestConversationId("");
    if (channelId && isQrChannel(kind)) void loadConversations(channelId);
  }

  function pickConversation(id: string) {
    const c = conversations.find((x) => x.id === id);
    setForm((f) => ({ ...f, conversationId: id || null, conversationName: c?.label ?? null }));
  }

  function setExecutive(index: number, patch: Partial<Executive>) {
    setForm((f) => ({ ...f, executives: f.executives.map((e, i) => (i === index ? { ...e, ...patch } : e)) }));
  }

  function insertVariable(key: string) {
    const token = `{${key}}`;
    const el = messageRef.current;
    setForm((f) => {
      const text = f.messageText ?? "";
      const start = el?.selectionStart ?? text.length;
      const end = el?.selectionEnd ?? text.length;
      return { ...f, messageText: text.slice(0, start) + token + text.slice(end) };
    });
    requestAnimationFrame(() => el?.focus());
  }

  function pickTemplate(value: string) {
    const t = channelTemplates.find((x) => templateKey(x) === value);
    setForm((f) => ({
      ...f,
      templateName: t?.name ?? null,
      templateLanguage: t?.language ?? null,
      templateValues: Object.fromEntries((t?.fields ?? []).map((field, i) => [field.key, f.templateValues[field.key] ?? defaultMapping(field.key, i)])),
    }));
  }

  function setMapping(key: string, patch: Partial<{ source: ValueSource; text: string }>) {
    setForm((f) => ({
      ...f,
      templateValues: { ...f.templateValues, [key]: { ...(f.templateValues[key] ?? { source: "fixed" }), ...patch } },
    }));
  }

  async function save(silent = false): Promise<boolean> {
    setSaving(true);
    try {
      const fields = qr ? [] : (selectedTemplate?.fields ?? []);
      const data = await jsonOrThrow<{ integration: Integration; stats: Stats }>(
        await fetch("/api/configuracion/colibly", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            channelId: form.channelId,
            channelName: form.channelName,
            channelKind: form.channelKind,
            recipientMode: form.recipientMode,
            fixedPhone: form.fixedPhone,
            conversationId: form.conversationId,
            conversationName: form.conversationName,
            messageText: form.messageText,
            executives: form.executives,
            templateName: form.templateName,
            templateLanguage: form.templateLanguage,
            templateValues: Object.fromEntries(fields.map((f) => [f.key, form.templateValues[f.key] ?? { source: "fixed", text: "" }])),
            labels: form.labels,
            accountIds: form.accountIds,
            scorerIds: form.scorerIds,
            includeExisting: form.includeExisting,
          }),
        }),
      );
      applyIntegration(data.integration, data.stats);
      if (!silent) success("Configuración guardada");
      return true;
    } catch (err) {
      toastError(err instanceof Error ? err.message : "No se pudo guardar");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function toggleEnabled(enabled: boolean) {
    setToggling(true);
    try {
      const res = await fetch("/api/configuracion/colibly", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json();
      if (data.integration) {
        setSaved(data.integration);
        setForm((f) => ({ ...f, enabled: data.integration.enabled, activatedAt: data.integration.activatedAt }));
      }
      if (!res.ok) throw new Error(data.error || "No se pudo cambiar");
      success(enabled ? "Envío automático encendido" : "Envío automático apagado");
    } catch (err) {
      toastError(err instanceof Error ? err.message : "No se pudo cambiar");
    } finally {
      setToggling(false);
    }
  }

  async function runNow() {
    setRunning(true);
    try {
      await jsonOrThrow(await fetch("/api/configuracion/colibly/run", { method: "POST" }));
      success("Corrida en cola. El historial se actualiza en unos segundos.");
      setTimeout(() => void loadPushes(), 8000);
    } catch (err) {
      toastError(err instanceof Error ? err.message : "No se pudo ejecutar");
    } finally {
      setRunning(false);
    }
  }

  /** Guarda lo que está en pantalla y manda la prueba con esa configuración. */
  async function testSend() {
    setTesting(true);
    try {
      if (!(await save(true))) return;
      const data = await jsonOrThrow<{ sampleLead: string; executive: string | null }>(
        await fetch("/api/configuracion/colibly/test-send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(qr ? { conversationId: testConversationId || form.conversationId } : { phone: testPhone }),
        }),
      );
      success(
        `Prueba enviada con los datos de ${data.sampleLead}` +
          (data.executive ? `, arrobando a ${data.executive} (sigue en turno; la prueba no avanza el turno)` : ""),
      );
    } catch (err) {
      toastError(err instanceof Error ? err.message : "No se pudo enviar la prueba");
    } finally {
      setTesting(false);
    }
  }

  async function retry(row: PushRow) {
    try {
      await jsonOrThrow(await fetch(`/api/configuracion/colibly/pushes/${row.id}/retry`, { method: "POST" }));
      success("Reintento en cola");
      void loadPushes();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "No se pudo reintentar");
    }
  }

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto space-y-6">
        <SkeletonDetail />
      </div>
    );
  }

  const columns: TableColumn<PushRow>[] = [
    {
      key: "lead",
      header: "Lead",
      render: (r) => (
        <div className="min-w-0">
          <Link href={`/whatsapp/chat/${r.accountId}/${r.chatId}`} className="text-foreground hover:text-accent">
            {r.leadName}
          </Link>
          <p className="text-xs text-muted-darker font-mono">{r.phone}</p>
        </div>
      ),
    },
    { key: "account", header: "Cuenta", hideBelow: "md", render: (r) => r.accountName },
    { key: "executive", header: "Ejecutivo", hideBelow: "sm", render: (r) => r.executiveName ?? <span className="text-muted-darker">—</span> },
    {
      key: "label",
      header: "Calificación",
      render: (r) => (
        <span>
          {LABEL_TEXT[r.label] ?? r.label} <span className="font-mono text-muted-darker">{r.score}</span>
        </span>
      ),
    },
    {
      key: "status",
      header: "Estado",
      render: (r) => (
        <div className="space-y-1">
          <Badge tone={STATUS_BADGE[r.status].tone} size="sm">
            {STATUS_BADGE[r.status].text}
          </Badge>
          {r.error && <p className="text-xs text-danger break-words max-w-xs">{r.error}</p>}
          {r.status === "FAILED" && (
            <Button variant="link" size="sm" icon={RotateCcw} onClick={() => void retry(r)}>
              Reintentar
            </Button>
          )}
        </div>
      ),
    },
    {
      key: "date",
      header: "Fecha",
      hideBelow: "sm",
      render: (r) => (
        <span className="font-mono text-xs">{formatDateTime(r.sentAt ?? r.createdAt, { dateStyle: "short", timeStyle: "short" })}</span>
      ),
    },
  ];

  const connected = Boolean(catalog);
  const dirtyKey = apiKeyInput.trim() !== (saved?.apiKey ?? "");

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <Link
        href="/configuracion"
        className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-foreground transition-colors"
      >
        <ArrowLeft size={14} /> Configuración
      </Link>

      <PageHeader
        title="Envío de leads a Colibly"
        description="Cuando un calificador deja un chat en oportunidad o prioridad alta, WAB manda un WhatsApp desde un número de Colibly: un aviso por QR a un grupo o chat de tu equipo, o una plantilla al lead. Colibly solo se usa como mensajero. Cada chat se envía una sola vez."
      />

      {/* Estado */}
      <Card>
        <CardBody className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>Envío automático</CardTitle>
              <Badge tone={saved?.enabled ? "success" : "neutral"} pulse={saved?.enabled}>
                {saved?.enabled ? "Encendido" : "Apagado"}
              </Badge>
            </div>
            <Switch
              checked={Boolean(saved?.enabled)}
              onCheckedChange={toggleEnabled}
              disabled={toggling || !saved?.hasApiKey}
              label="Encender envío automático"
            />
          </div>
          <p className="text-sm text-muted-darker">
            Revisa cada 5 minutos y envía hasta 20 leads por corrida.{" "}
            {saved?.enabled && saved.activatedAt && !saved.includeExisting && (
              <>Solo cuenta leads calificados desde el {formatDateTime(saved.activatedAt, { dateStyle: "medium", timeStyle: "short" })}.</>
            )}
          </p>
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
            <span>
              Enviados <span className="font-mono text-foreground">{stats.SENT}</span>
            </span>
            <span>
              Con error <span className="font-mono text-danger">{stats.FAILED}</span>
            </span>
            <span>
              Pendientes <span className="font-mono text-foreground">{stats.PENDING}</span>
            </span>
            {saved?.lastRunAt && (
              <span className="text-muted-darker">
                Última corrida{" "}
                <span className="font-mono">{formatDateTime(saved.lastRunAt, { dateStyle: "short", timeStyle: "short" })}</span>
              </span>
            )}
          </div>
          {saved?.lastError && <Banner tone="warning" title="Último aviso">{saved.lastError}</Banner>}
          {saved?.enabled && (
            <Button variant="secondary" size="sm" icon={Play} onClick={runNow} loading={running}>
              Ejecutar ahora
            </Button>
          )}
        </CardBody>
      </Card>

      {/* Conexión */}
      <Card>
        <CardBody className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Conexión con Colibly</CardTitle>
            {(catalog?.organization.name || saved?.organizationName) && (
              <Badge tone={connected ? "accent" : "neutral"}>{catalog?.organization.name ?? saved?.organizationName}</Badge>
            )}
          </div>
          <div className="flex flex-col sm:flex-row sm:items-end gap-3">
            <FormField
              label="Llave de API"
              hint="En Colibly: Integraciones → Llaves de API. Se guarda cifrada."
              className="flex-1"
            >
              {(id, describedBy) => (
                <PasswordInput
                  id={id}
                  aria-describedby={describedBy}
                  value={apiKeyInput}
                  placeholder="sk_live_…"
                  autoComplete="off"
                  onChange={(e) => setApiKeyInput(e.target.value)}
                />
              )}
            </FormField>
            <Button variant="secondary" icon={PlugZap} onClick={connect} loading={connecting}>
              {dirtyKey ? "Conectar y guardar" : "Probar conexión"}
            </Button>
          </div>
          {catalogError && <Banner tone="danger">{catalogError}</Banner>}
          {catalog && catalog.missingScopes.length > 0 && (
            <Banner tone="warning">A la llave le faltan permisos: {catalog.missingScopes.join(", ")}.</Banner>
          )}
        </CardBody>
      </Card>

      {connected && catalog && (
        <>
          {/* Qué leads */}
          <Card>
            <CardBody className="space-y-5">
              <CardTitle>Qué leads se envían</CardTitle>
              <div className="space-y-2">
                <p className="text-sm font-medium text-foreground">Calificaciones</p>
                <div className="flex flex-wrap gap-4">
                  {COLIBLY_LABELS.map((l) => (
                    <Checkbox
                      key={l.value}
                      label={l.label}
                      checked={form.labels.includes(l.value)}
                      onChange={(checked) =>
                        set("labels", checked ? [...form.labels, l.value] : form.labels.filter((x) => x !== l.value))
                      }
                    />
                  ))}
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <FormField label="Cuentas de WhatsApp" hint="Vacío = todas.">
                  {(id) => (
                    <MultiSelect id={id} options={accounts} value={form.accountIds} onChange={(v) => set("accountIds", v)} placeholder="Todas las cuentas" />
                  )}
                </FormField>
                <FormField label="Calificadores" hint="Vacío = cualquier calificador.">
                  {(id) => (
                    <MultiSelect id={id} options={scorers} value={form.scorerIds} onChange={(v) => set("scorerIds", v)} placeholder="Todos los calificadores" />
                  )}
                </FormField>
              </div>
              <Checkbox
                label="Incluir los leads que ya estaban calificados"
                description="Apagado: solo se envían los leads calificados después de encender el envío. Encendido: también los que ya están en estas calificaciones (se envían de 20 en 20 cada 5 minutos)."
                checked={form.includeExisting}
                onChange={(v) => set("includeExisting", v)}
              />
            </CardBody>
          </Card>

          {/* Mensaje */}
          <Card>
            <CardBody className="space-y-5">
              <CardTitle>Mensaje de WhatsApp</CardTitle>
              <FormField label="Número de Colibly que envía">
                {(id) => (
                  <Select id={id} value={form.channelId ?? ""} onChange={(e) => pickChannel(e.target.value)}>
                    <option value="">Elige un número</option>
                    {channels.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} · {c.phone} · {KIND_TEXT[c.kind] ?? c.kind}
                        {c.status !== "active" ? ` (${c.status})` : ""}
                      </option>
                    ))}
                  </Select>
                )}
              </FormField>

              {form.channelId && qr && (
                <>
                  <Banner tone="info">
                    Por QR no hay plantillas ni ventana de 24 horas, pero tampoco se le puede escribir primero a nadie:
                    el mensaje solo llega a un grupo o chat que ya exista en Colibly con este número. Para grupos, el
                    número debe tener los grupos encendidos en Colibly.
                  </Banner>
                  <FormField label="Destinatario">
                    {(id) => (
                      <Select id={id} value={form.recipientMode} onChange={(e) => set("recipientMode", e.target.value as RecipientMode)}>
                        {RECIPIENT_MODES_QR.map((m) => (
                          <option key={m.value} value={m.value}>
                            {m.label}
                          </option>
                        ))}
                      </Select>
                    )}
                  </FormField>
                  {form.recipientMode === "lead" && (
                    <Banner tone="warning">
                      Si el lead nunca le ha escrito a este número de Colibly, su envío queda con error y no se reintenta.
                    </Banner>
                  )}
                  {form.recipientMode === "conversation" && (
                    <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                      <FormField
                        label="Grupo o chat"
                        hint="Las 300 conversaciones más recientes de este número, grupos primero."
                        className="flex-1"
                      >
                        {(id) => (
                          <SearchableSelect
                            id={id}
                            options={
                              form.conversationId && !conversations.some((c) => c.id === form.conversationId)
                                ? [{ value: form.conversationId, label: form.conversationName ?? form.conversationId }, ...conversationOptions]
                                : conversationOptions
                            }
                            value={form.conversationId ?? ""}
                            onChange={pickConversation}
                            placeholder={conversationsLoading ? "Cargando…" : "Elige un grupo o chat"}
                            searchPlaceholder="Buscar por nombre o teléfono"
                            disabled={conversationsLoading}
                          />
                        )}
                      </FormField>
                      <Button
                        variant="ghost"
                        icon={RefreshCw}
                        onClick={() => form.channelId && void loadConversations(form.channelId)}
                        loading={conversationsLoading}
                        aria-label="Recargar conversaciones"
                      />
                    </div>
                  )}
                  {conversationsError && <Banner tone="danger">{conversationsError}</Banner>}

                  <div className="space-y-3">
                    <div>
                      <p className="text-sm font-medium text-foreground">Ejecutivos que reciben los leads</p>
                      <p className="text-xs text-muted-darker">
                        Se turnan uno por uno: el primer lead al primero, el siguiente al segundo, y así. Usa {"{ejecutivo}"} en el
                        texto para arrobar al que le toca. Vacío = nadie se arroba.
                      </p>
                    </div>
                    {form.executives.map((ex, i) => {
                      const next = saved?.executives.length
                        ? saved.executiveCursor % saved.executives.length === i
                        : false;
                      return (
                        <div key={i} className="flex flex-col sm:flex-row sm:items-end gap-2">
                          <FormField label={`Ejecutivo ${i + 1}`} className="flex-1">
                            {(id) => (
                              <Input id={id} value={ex.name} onChange={(e) => setExecutive(i, { name: e.target.value })} placeholder="Nombre" />
                            )}
                          </FormField>
                          <FormField label="WhatsApp" hint={i === 0 ? "10 dígitos o con lada" : undefined} className="flex-1">
                            {(id) => (
                              <Input id={id} value={ex.phone} onChange={(e) => setExecutive(i, { phone: e.target.value })} inputMode="tel" placeholder="5512345678" />
                            )}
                          </FormField>
                          <div className="flex items-center gap-2 sm:pb-1">
                            {next && <Badge tone="accent" size="sm">Sigue</Badge>}
                            <Button
                              variant="ghost"
                              size="sm"
                              icon={Trash2}
                              aria-label={`Quitar ejecutivo ${i + 1}`}
                              onClick={() => set("executives", form.executives.filter((_, j) => j !== i))}
                            />
                          </div>
                        </div>
                      );
                    })}
                    {form.executives.length < MAX_EXECUTIVES && (
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={Plus}
                        onClick={() => set("executives", [...form.executives, { name: "", phone: "" }])}
                      >
                        Agregar ejecutivo
                      </Button>
                    )}
                  </div>

                  <FormField
                    label="Texto del mensaje"
                    hint={`Toca una variable para insertarla. Una línea cuyas variables vienen vacías no se manda. Máx. ${MESSAGE_TEXT_MAX} caracteres.`}
                  >
                    {(id, describedBy) => (
                      <Textarea
                        id={id}
                        ref={messageRef}
                        aria-describedby={describedBy}
                        rows={9}
                        maxLength={MESSAGE_TEXT_MAX}
                        value={form.messageText ?? ""}
                        onChange={(e) => set("messageText", e.target.value)}
                        className="font-mono text-sm"
                      />
                    )}
                  </FormField>
                  <div className="flex flex-wrap gap-1.5">
                    {TEXT_VARIABLES.map((v) => (
                      <Button key={v.value} variant="secondary" size="sm" onClick={() => insertVariable(v.value)} title={v.label}>
                        {`{${v.value}}`}
                      </Button>
                    ))}
                  </div>
                </>
              )}

              {form.channelId && !qr && (
                <>
                  <Banner tone="info">
                    El lead nunca le ha escrito a ese número de Colibly, así que solo se le puede mandar una plantilla aprobada por Meta.
                  </Banner>
                  <FormField label="Destinatario">
                    {(id) => (
                      <Select id={id} value={form.recipientMode} onChange={(e) => set("recipientMode", e.target.value as RecipientMode)}>
                        {RECIPIENT_MODES_TEMPLATE.map((m) => (
                          <option key={m.value} value={m.value}>
                            {m.label}
                          </option>
                        ))}
                      </Select>
                    )}
                  </FormField>
                  {form.recipientMode === "fixed" && (
                    <FormField label="Número fijo" hint="10 dígitos (México) o con lada internacional.">
                      {(id, describedBy) => (
                        <Input id={id} aria-describedby={describedBy} value={form.fixedPhone ?? ""} onChange={(e) => set("fixedPhone", e.target.value)} inputMode="tel" placeholder="5512345678" />
                      )}
                    </FormField>
                  )}

                  <FormField label="Plantilla" hint="Plantillas aprobadas del número elegido. Las que llevan archivo en el encabezado no se pueden enviar por la API.">
                    {(id, describedBy) => (
                      <Select
                        id={id}
                        aria-describedby={describedBy}
                        value={selectedTemplate ? templateKey(selectedTemplate) : ""}
                        onChange={(e) => pickTemplate(e.target.value)}
                        disabled={!form.channelId}
                      >
                        <option value="">Elige una plantilla</option>
                        {channelTemplates.map((t) => (
                          <option key={templateKey(t)} value={templateKey(t)} disabled={!t.sendable}>
                            {t.name} ({t.language}, {t.category}){t.sendable ? "" : " — no enviable"}
                          </option>
                        ))}
                      </Select>
                    )}
                  </FormField>

                  {form.templateName && !selectedTemplate && (
                    <Banner tone="warning">
                      La plantilla guardada ({form.templateName}) ya no aparece aprobada en Colibly para este número.
                    </Banner>
                  )}

                  {selectedTemplate && (
                    <div className="space-y-4">
                      <div className="rounded-lg border border-border bg-surface-light p-3 text-sm whitespace-pre-wrap">
                        {selectedTemplate.body}
                      </div>
                      {selectedTemplate.fields.length === 0 ? (
                        <p className="text-sm text-muted-darker">Esta plantilla no lleva variables.</p>
                      ) : (
                        selectedTemplate.fields.map((field) => {
                          const m = form.templateValues[field.key] ?? { source: "fixed" as ValueSource, text: "" };
                          return (
                            <div key={field.key} className="grid gap-3 sm:grid-cols-2 sm:items-end">
                              <FormField label={`${field.label}${field.example ? ` · ej. ${field.example}` : ""}`}>
                                {(id) => (
                                  <Select id={id} value={m.source} onChange={(e) => setMapping(field.key, { source: e.target.value as ValueSource })}>
                                    {VALUE_SOURCES.map((s) => (
                                      <option key={s.value} value={s.value}>
                                        {s.label}
                                      </option>
                                    ))}
                                  </Select>
                                )}
                              </FormField>
                              <FormField label={m.source === "fixed" ? "Texto" : "Si viene vacío, usar"}>
                                {(id) => (
                                  <Input id={id} value={m.text ?? ""} onChange={(e) => setMapping(field.key, { text: e.target.value })} placeholder={m.source === "fixed" ? "" : "ej. hola"} />
                                )}
                              </FormField>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </>
              )}
            </CardBody>
            <CardFooter className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="flex flex-col sm:flex-row sm:items-end gap-2 flex-1">
                {form.channelId && qr && form.recipientMode !== "conversation" && (
                  <FormField label="Grupo o chat para la prueba" className="flex-1">
                    {(id) => (
                      <SearchableSelect
                        id={id}
                        options={conversationOptions}
                        value={testConversationId}
                        onChange={setTestConversationId}
                        placeholder={conversationsLoading ? "Cargando…" : "Elige un grupo o chat"}
                        searchPlaceholder="Buscar por nombre o teléfono"
                      />
                    )}
                  </FormField>
                )}
                {form.channelId && !qr && (
                  <FormField label="Tu número para la prueba" className="flex-1">
                    {(id) => <Input id={id} value={testPhone} onChange={(e) => setTestPhone(e.target.value)} inputMode="tel" placeholder="5512345678" />}
                  </FormField>
                )}
                <Button
                  variant="secondary"
                  icon={Send}
                  onClick={testSend}
                  loading={testing}
                  disabled={!form.channelId || saving}
                  title="Guarda la configuración y manda un mensaje de prueba con los datos del lead calificado más reciente"
                >
                  Enviar mensaje de prueba
                </Button>
              </div>
              <Button icon={Save} onClick={() => void save()} loading={saving && !testing}>
                Guardar configuración
              </Button>
            </CardFooter>
          </Card>

        </>
      )}

      {/* Historial */}
      <section className="space-y-3">
        <SectionHeader
          eyebrow="Historial"
          title="Leads enviados"
          action={
            <div className="flex items-center gap-2">
              <Select
                aria-label="Filtrar por estado"
                value={pushStatus}
                onChange={(e) => {
                  setPushLoading(true);
                  setPushStatus(e.target.value);
                  setPushPage(1);
                }}
              >
                <option value="">Todos</option>
                <option value="SENT">Enviados</option>
                <option value="FAILED">Con error</option>
                <option value="PENDING">Pendientes</option>
              </Select>
              <Button variant="ghost" size="sm" icon={RefreshCw} onClick={() => void loadPushes()} aria-label="Actualizar" />
            </div>
          }
        />
        <Table
          columns={columns}
          rows={pushes}
          rowKey={(r) => r.id}
          loading={pushLoading}
          error={pushError}
          onRetry={() => void loadPushes()}
          emptyIcon={Send}
          emptyTitle="Aún no se ha enviado ningún lead"
          emptyDescription="Aparecerán aquí en cuanto se encienda el envío y un lead califique."
        />
        <Pagination currentPage={pushPage} totalPages={Math.ceil(pushTotal / 25)} onPageChange={(p) => { setPushLoading(true); setPushPage(p); }} />
      </section>
    </div>
  );
}
