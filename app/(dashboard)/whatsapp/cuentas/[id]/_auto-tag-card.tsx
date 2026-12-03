"use client";

import { useState, useEffect, useCallback } from "react";
import { Card, CardHeader, CardTitle, CardBody } from "@/app/components/ui/card";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { Textarea } from "@/app/components/ui/textarea";
import { Switch } from "@/app/components/ui/switch";
import { FormField } from "@/app/components/ui/form-field";
import { Banner } from "@/app/components/ui/banner";
import { ConfirmDialog } from "@/app/components/ui/confirm-dialog";
import { Spinner } from "@/app/components/ui/spinner";
import { useToast } from "@/app/components/ui/toast";

// Etiquetado automático por origen — ver lib/whatsapp/auto-tag.ts.

interface AutoTagConfig {
  enabled: boolean;
  phrases: string[];
  matchTagName: string | null;
  defaultTagName: string | null;
}

// Texto fijo que Meta manda como primer mensaje en los anuncios con formulario.
const META_FORM_PHRASES = ["Completé el formulario", "He completado el formulario"];

export function AutoTagCard({ accountId }: { accountId: string }) {
  const { success, error: toastError } = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<AutoTagConfig | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [phrasesText, setPhrasesText] = useState("");
  const [matchTagName, setMatchTagName] = useState("");
  const [defaultTagName, setDefaultTagName] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [tagNames, setTagNames] = useState<string[]>([]);
  const [confirmBackfill, setConfirmBackfill] = useState(false);
  const [backfilling, setBackfilling] = useState(false);

  const applyConfig = useCallback((c: AutoTagConfig) => {
    setSaved(c);
    setEnabled(c.enabled);
    setPhrasesText(c.phrases.join("\n"));
    setMatchTagName(c.matchTagName ?? "");
    setDefaultTagName(c.defaultTagName ?? "");
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch(`/api/whatsapp/accounts/${accountId}/auto-tag`).then((r) => (r.ok ? r.json() : Promise.reject(new Error()))),
      fetch("/api/whatsapp/tags").then((r) => r.json()).catch(() => []),
    ])
      .then(([config, tags]) => {
        if (cancelled) return;
        applyConfig(config);
        setTagNames(Array.isArray(tags) ? tags.map((t: { name: string }) => t.name) : []);
      })
      .catch(() => !cancelled && toastError("Error al cargar el etiquetado automático"))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [accountId, applyConfig, toastError]);

  const phrases = phrasesText.split("\n").map((p) => p.trim()).filter(Boolean);
  const dirty =
    !!saved &&
    (saved.enabled !== enabled ||
      saved.phrases.join("\n") !== phrases.join("\n") ||
      (saved.matchTagName ?? "") !== matchTagName.trim() ||
      (saved.defaultTagName ?? "") !== defaultTagName.trim());

  async function handleSave() {
    setFormError(null);
    setSaving(true);
    try {
      const res = await fetch(`/api/whatsapp/accounts/${accountId}/auto-tag`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled,
          phrases,
          matchTagName: matchTagName.trim() || null,
          defaultTagName: defaultTagName.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Error al guardar");
      applyConfig(data);
      success("Etiquetado automático guardado");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Error al guardar");
    } finally {
      setSaving(false);
    }
  }

  async function handleBackfill() {
    setBackfilling(true);
    try {
      const res = await fetch(`/api/whatsapp/accounts/${accountId}/auto-tag/backfill`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Error al aplicar");
      const total = data.matched + data.defaulted;
      success(
        total === 0
          ? "No había chats pendientes de etiquetar"
          : `${total} chats etiquetados: ${data.matched} «${saved?.matchTagName ?? ""}»` +
              (saved?.defaultTagName ? ` y ${data.defaulted} «${saved.defaultTagName}»` : "")
      );
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Error al aplicar");
    } finally {
      setBackfilling(false);
      setConfirmBackfill(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Etiquetado automático por origen</CardTitle>
      </CardHeader>
      <CardBody className="space-y-4">
        {loading ? (
          <div className="flex justify-center py-4">
            <Spinner />
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between py-1">
              <div>
                <p className="text-sm font-medium text-foreground">Etiquetar chats nuevos según su primer mensaje</p>
                <p className="text-xs text-muted-darker">
                  Si el primer mensaje del lead contiene alguna de las frases, o el chat lo abrió una automatización de Lead Ads,
                  recibe la etiqueta de coincidencia; si no, la etiqueta por defecto. Un chat ya etiquetado no se vuelve a tocar.
                </p>
              </div>
              <Switch checked={enabled} onCheckedChange={setEnabled} />
            </div>

            {formError && <Banner tone="danger">{formError}</Banner>}

            <FormField label="Frases a detectar" hint="Una por línea. No distingue mayúsculas ni acentos.">
              {(id) => (
                <Textarea
                  id={id}
                  rows={3}
                  value={phrasesText}
                  onChange={(e) => setPhrasesText(e.target.value)}
                  placeholder={META_FORM_PHRASES.join("\n")}
                />
              )}
            </FormField>
            {phrases.length === 0 && (
              <button
                type="button"
                onClick={() => setPhrasesText(META_FORM_PHRASES.join("\n"))}
                className="text-xs text-accent hover:underline"
              >
                Usar las frases del formulario de Meta
              </button>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <FormField label="Etiqueta si coincide" hint="Ej.: Facebook (Formularios). Se crea si no existe.">
                {(id) => (
                  <Input id={id} list="auto-tag-names" value={matchTagName} onChange={(e) => setMatchTagName(e.target.value)} maxLength={50} />
                )}
              </FormField>
              <FormField label="Etiqueta por defecto (opcional)" hint="Ej.: Google. Vacío = no etiquetar los demás.">
                {(id) => (
                  <Input id={id} list="auto-tag-names" value={defaultTagName} onChange={(e) => setDefaultTagName(e.target.value)} maxLength={50} />
                )}
              </FormField>
            </div>
            {/* Sugerencias del catálogo global; el navegador filtra mientras se escribe. */}
            <datalist id="auto-tag-names">
              {tagNames.map((n) => (
                <option key={n} value={n} />
              ))}
            </datalist>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="secondary"
                onClick={() => setConfirmBackfill(true)}
                disabled={!saved?.enabled || dirty || backfilling}
                title={dirty ? "Guarda los cambios primero" : undefined}
              >
                Aplicar a chats existentes
              </Button>
              <Button onClick={handleSave} loading={saving} disabled={!dirty}>
                Guardar
              </Button>
            </div>
          </>
        )}
      </CardBody>

      <ConfirmDialog
        open={confirmBackfill}
        onClose={() => setConfirmBackfill(false)}
        onConfirm={handleBackfill}
        loading={backfilling}
        tone="primary"
        title="Etiquetar chats existentes"
        description="Se aplicará la regla guardada a todos los chats de esta cuenta que aún no tengan ninguna de las dos etiquetas. Los chats sin mensajes del lead reciben la etiqueta por defecto. No quita etiquetas."
        confirmLabel="Aplicar"
      />
    </Card>
  );
}
