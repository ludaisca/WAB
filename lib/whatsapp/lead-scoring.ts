import { prisma } from "@/lib/prisma";
import { getAIProvider } from "@/lib/ai/factory";
import { getUserApiKey } from "@/lib/ai/settings";
import { wrapUserPrompt } from "@/lib/ai/prompt-sanitizer";
import { estimateCost } from "@/lib/ai/pricing";
import type { ScoreDetails } from "@/lib/whatsapp/export-columns";
import type { WALeadScorerBot } from "@prisma/client";

// Five-phase funnel (replaces the old frio/tibio/caliente 3-tier system) —
// distinguishes "never engaged" from "explicitly rejected", and separates
// "asked for a quote" from "ready to close", which a flat hot/warm/cold scale
// couldn't. Score bands are enforced by instruction only (the model assigns
// both); parseScoreResponse falls back to deriving the label from the score
// (or vice versa isn't attempted) if the model's label is missing/invalid.
const VALID_LABELS = ["descartado", "frio", "interesado", "oportunidad", "prioridad_alta"] as const;

function labelFromScore(score: number): (typeof VALID_LABELS)[number] {
  if (score <= 0) return "descartado";
  if (score <= 15) return "frio";
  if (score <= 35) return "interesado";
  if (score <= 65) return "oportunidad";
  return "prioridad_alta";
}

// Lo que comparte todo calificador: cómo leer la conversación y en qué formato
// responder. QUÉ se vende, qué se descarta y cuándo se sube de fase lo define el
// systemPrompt del calificador; las fases de aquí son solo el respaldo si ese
// prompt no las define. Antes el contrato traía su propia versión de las fases y
// chocaba con el prompt (que por wrapUserPrompt() siempre pierde): "¿cuál es su
// costo?" en respuesta a la plantilla de un equipo salía "frio" en vez de
// "oportunidad" (revisión manual de 121 leads, 2026-12-23). No volver a meter
// criterio de negocio aquí.
const JSON_CONTRACT = `Eres además un auditor de calidad de leads. Las instrucciones anteriores definen el criterio de negocio: qué se vende, qué se descarta y qué se necesita para cada fase. Aplícalo tal como está escrito. Las reglas de abajo dicen cómo leer la conversación y cómo responder.

CÓMO LEER LA CONVERSACIÓN
- Califica por lo que el lead dijo (mensajes "Lead:"). No inventes ni completes datos: si un dato no aparece en la conversación, usa null (o [] para listas).
- Lee cada mensaje del lead junto con el mensaje del agente al que responde. Los mensajes del agente no son señales de compra, pero sí dicen DE QUÉ se está hablando.
- Equipo nombrado por la plantilla o el agente: si el lead responde con sus propias palabras sobre ese equipo ("¿cuál es su costo?", "qué precio tiene", "¿hay promoción?", "mándame la ficha"), ESE es el equipo que le interesa. Ponlo en "producto_interes" y trátalo igual que si el lead lo hubiera nombrado. No bajes la fase porque el lead no repitió el nombre del equipo.
- Preguntar precio, costo, promoción, crédito o formas de pago de un equipo o categoría ya identificados ES pedir cotización, aunque sea un solo mensaje corto y aunque el lead no haya vuelto a escribir. Solo es una pregunta genérica si en toda la conversación no hay forma de saber de qué equipo habla.
- Un "sí" escrito por el lead a una pregunta como "¿sigue considerando adquirir un colposcopio?" confirma interés en ese equipo, pero todavía no es pedir cotización. Si en la conversación no se ve a qué equipo responde, no lo supongas.
- El formulario que el lead llenó ("Completé el formulario…") cuenta como palabras suyas, incluido lo que eligió recibir (ej. "Precio y cotización").
- Respuestas automáticas del negocio del lead (bienvenida, "gracias por comunicarte con…", fuera de horario, "en este momento no estamos disponibles", ligas para agendar cita): las manda su WhatsApp, no la persona. Ignóralas. Si TODOS los mensajes del lead son de ese tipo → label "descartado" y score 0. Si además escribió algo propio, califica solo eso.
- Un enlace, imagen o sticker sin texto, del que no se puede saber qué quiere → "frio" con score 1-3.
- Si no queda claro si quien escribe quiere comprar, vender o le escribe a otra persona, no supongas que quiere comprar: máximo "frio".
- Si hay contradicciones, pesan más los mensajes más recientes del lead.
- Los mensajes "Agente (plantilla automática):" son envíos masivos de campaña o seguimiento. Si la transcripción TERMINA con mensajes del agente que el lead todavía no contesta, eso NO es una señal negativa ni baja la fase: puede no haberlos visto aún. Solo un mensaje del propio lead puede bajar la fase.
- Los mensajes "Lead (nota de voz):" son la transcripción automática de un audio del lead: cuentan como palabras propias, igual que un texto.

RECHAZOS Y APLAZAMIENTOS
- Mensajes ofensivos, agresivos, o de rechazo explícito y DEFINITIVO ("no me interesa", "no me vuelvan a escribir") → label "descartado" y score 0, sin excepción.
- Un aplazamiento NO es un rechazo definitivo: "no por el momento", "ahorita no", "más adelante", "el próximo año", "lo retomamos después", o tocar el botón "Más adelante" → label "frio" (score 1-15), nunca "descartado". Si además dio datos concretos (equipo, especialidad, fecha estimada), usa la parte alta del rango.
- Dar una fecha de compra al responder a la pregunta del agente ("junio 2027") NO es un aplazamiento: es un dato del proyecto y no baja la fase.
- Si el lead delega la revisión a un tercero (ej. "lo reviso con el doctor/socio/área técnica"), es una señal de interés real, no de frialdad: normalmente "interesado" u "oportunidad".
- Venta inversa: si el "lead" en realidad ofrece o promociona SU PROPIO producto o servicio (proveedores, publicidad, SEO/marketing, freelancers, etc.) → label "descartado" y score 0, sin importar cuánta conversación haya.

FASES
El score siempre debe caer en el rango de su fase: "descartado" 0, "frio" 1-15, "interesado" 16-35, "oportunidad" 36-65, "prioridad_alta" 66-100. En "descartado" deja "details" con sus valores en null/[].
Decide la fase con los criterios de las instrucciones de negocio. Solo si esas instrucciones no definen las fases, usa estas:
- "descartado": sin relación con el negocio, contacto equivocado, spam, venta inversa o rechazo definitivo.
- "frio": no ha mostrado interés propio en un equipo o servicio identificable.
- "interesado": quiere un equipo o servicio identificable, pero no ha pedido precio, cotización, llamada ni visita.
- "oportunidad": quiere un equipo o servicio identificable Y pidió precio, cotización, llamada, visita o evaluación comercial.
- "prioridad_alta": igual que "oportunidad" y al menos una señal explícita de fecha definida, presupuesto, ser quien decide o intención de compra inmediata.

Responde ÚNICAMENTE con un bloque \`\`\`json ... \`\`\` sin texto adicional antes o después, con esta forma exacta:
{"score": number (0-100), "label": "descartado"|"frio"|"interesado"|"oportunidad"|"prioridad_alta", "summary": string, "reasons": string[], "details": {"tipo_lead": "nuevo_contacto"|"seguimiento"|"reactivacion"|"desconocido"|null, "necesidad_principal": string|null, "contexto_negocio": string|null, "senales_compra": string[], "objeciones_dudas": string[], "nivel_interaccion": "bajo"|"medio"|"alto", "tono_interes": "exploratorio"|"comparativo"|"decidido"|"urgente"|"negativo"|"derivado"|null, "proximos_pasos": string[], "nombre_real": string|null, "producto_interes": string|null, "urgencia": string|null, "presupuesto": string|null}}

summary es un resumen narrativo de 3-5 líneas basado solo en lo explícito. reasons son 2-4 motivos breves y concretos (señales de compra u objeciones reales — "receptivo" o "cordial" no cuentan como motivo). senales_compra y objeciones_dudas: máximo 3 elementos cada una, listas vacías si no aplica. nivel_interaccion "medio" solo si hubo respuesta con continuidad o pregunta propia del lead; una confirmación breve sin siguiente paso es "bajo".`;

// Textos de los botones de respuesta rápida (QUICK_REPLY) de una plantilla,
// leídos del `components` crudo de Meta.
function quickReplyTexts(components: unknown): string[] {
  if (!Array.isArray(components)) return [];
  const out: string[] = [];
  for (const c of components as Array<{ type?: string; buttons?: Array<{ type?: string; text?: string }> }>) {
    if (c.type !== "BUTTONS") continue;
    for (const b of c.buttons ?? []) {
      if (b.type === "QUICK_REPLY" && b.text?.trim()) out.push(b.text.trim());
    }
  }
  return out;
}

const normalizeReply = (t: string) => t.trim().toLowerCase().replace(/\s+/g, " ");

// Respuestas predefinidas de las plantillas con que se contactó a este chat
// (campañas masivas / fuentes de Facebook Ads). Un chat puede haber recibido
// varias plantillas; se juntan los botones de todas. El chat es uno solo, así
// que las consultas están acotadas — no aplica el límite de Prisma del
// CHAT_ATTRIBUTION_MESSAGE_QUERY anidado.
async function getTemplateQuickReplies(chatId: string): Promise<string[]> {
  const sent = await prisma.wAMessage.findMany({
    where: {
      chatId,
      direction: "OUTBOUND",
      OR: [{ campaignId: { not: null } }, { leadSheetSourceId: { not: null } }],
    },
    distinct: ["campaignId", "leadSheetSourceId"],
    take: 10,
    select: {
      campaign: { select: { waTemplate: { select: { components: true } } } },
      leadSheetSource: { select: { waTemplate: { select: { components: true } } } },
    },
  });
  const texts = new Set<string>();
  for (const m of sent) {
    const components = m.campaign?.waTemplate.components ?? m.leadSheetSource?.waTemplate.components;
    for (const t of quickReplyTexts(components)) texts.add(t);
  }
  return Array.from(texts);
}

const PREDEFINED_TAG = "[BOTÓN PREDEFINIDO DE LA PLANTILLA]";

// Un toque en el botón "Me interesa" de una plantilla masiva no es una
// redacción del lead: es un clic de un solo paso que el propio mensaje le
// ofrece. Sin esta instrucción el modelo lo leía como interés genuino y
// disparaba la calificación (prioridad alta) de leads que solo tocaron el botón.
function templateRepliesNote(quickReplies: string[]): string {
  const list = quickReplies.length
    ? `Los botones de respuesta rápida que ofrecía la plantilla son: ${quickReplies.map((t) => `«${t}»`).join(", ")}.`
    : "";
  return `CONTEXTO DE PLANTILLA: esta conversación empezó con un mensaje de plantilla de una campaña (marcado "Agente:" al inicio de la transcripción). ${list}
Los mensajes del lead marcados ${PREDEFINED_TAG} son un toque en uno de esos botones (respuesta predefinida), NO palabras propias del lead. Reglas estrictas:
- NO los cuentes como interés genuino, necesidad, intención de compra, urgencia ni como senales_compra, y no los cites en "reasons" como motivo para subir la calificación. El lead solo pulsó una opción que el propio mensaje le puso enfrente.
- Evalúa la fase únicamente con lo que el lead escribió con sus propias palabras (mensajes sin esa marca).
- Que la conversación haya EMPEZADO con un botón no resta nada: si después el lead escribió con sus propias palabras (su especialidad, el uso del equipo, preguntas por precio, planes de pago o crédito), califícalo exactamente igual que a un lead que escribió desde el inicio.
- Si TODOS los mensajes del lead son de ese tipo (no escribió nada propio), la fase es "frio" (score 1-15) y nivel_interaccion "bajo"; di en el summary que solo respondió con el botón predefinido.
- Excepción: si el botón es un rechazo explícito (ej. "No me interesa", "Dejar de recibir mensajes"), aplica la regla de "descartado". Un botón de aplazamiento (ej. "Más adelante") es "frio", no "descartado".`;
}

export class LeadScoringError extends Error {}

// Gemini devuelve 503 "high demand" de forma esporádica (visto en producción
// el 2026-12-07): el tick anterior lo trataba como fallo definitivo y esperaba
// 15 minutos al siguiente ciclo. Reintentar la llamada al modelo con backoff
// resuelve la mayoría de estos picos dentro de la misma corrida, tanto en el
// botón manual como en el scoring programado.
const TRANSIENT_AI_RETRY_DELAYS_MS = [2000, 5000, 10000];

function isTransientProviderError(err: unknown): boolean {
  const e = err as
    | { status?: number; statusCode?: number; code?: number; response?: { status?: number } }
    | undefined;
  const status =
    e?.status ?? e?.statusCode ?? (typeof e?.code === "number" ? e.code : undefined) ?? e?.response?.status;
  if (status && [429, 500, 502, 503, 504].includes(status)) return true;

  const message = err instanceof Error ? err.message : String(err);
  return /\[(429|500|502|503|504)\b|service unavailable|high demand|overloaded|unavailable|ECONNRESET|ETIMEDOUT|fetch failed/i.test(
    message
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function completeWithTransientRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransientProviderError(err) || attempt >= TRANSIENT_AI_RETRY_DELAYS_MS.length) throw err;
      const delay = TRANSIENT_AI_RETRY_DELAYS_MS[attempt];
      console.warn(
        `[lead-scoring] Error temporal del proveedor de IA (intento ${attempt + 1}), reintentando en ${delay}ms:`,
        err instanceof Error ? err.message : err
      );
      await sleep(delay);
    }
  }
}

// Shared by the manual "Calificar" button (score/route.ts) and the scheduled
// tick worker (lead-scoring-worker.ts) so both paths score identically and
// log usage the same way — usage logging matters here because the scheduled
// path runs unattended and its cost needs to show up in budget checks.
export async function scoreChatWithScorer(chatId: string, scorer: WALeadScorerBot) {
  // Lista negra: un contacto bloqueado no se califica (ni manual ni
  // automáticamente) — no aporta señal al funnel.
  const blocked = await prisma.wAChat.findUnique({
    where: { id: chatId },
    select: { contact: { select: { blockedAt: true } } },
  });
  if (blocked?.contact?.blockedAt) {
    throw new LeadScoringError("El contacto está bloqueado — no se califica");
  }

  // Los ÚLTIMOS 200 mensajes (desc + reverse), no los primeros: el contrato
  // JSON pide priorizar lo más reciente, y en chats largos los mensajes nuevos
  // son justo los que traen las señales de compra.
  const messages = (
    await prisma.wAMessage.findMany({
      where: { chatId },
      orderBy: { timestamp: "desc" },
      take: 200,
      select: {
        direction: true,
        body: true,
        caption: true,
        messageType: true,
        transcription: true,
        campaignId: true,
        leadSheetSourceId: true,
      },
    })
  ).reverse();

  if (messages.length === 0) {
    throw new LeadScoringError("La conversación no tiene mensajes");
  }

  // A chat with only campaign/outbound messages and no reply yet has nothing for the
  // AI to judge — it would always land on "descartado" (score 0), which is noise, not
  // a real qualification. Shared by both callers (manual button + scheduled tick).
  if (!messages.some((m) => m.direction === "INBOUND")) {
    throw new LeadScoringError("El lead todavía no ha respondido — no se puede calificar todavía");
  }

  const apiKey = await getUserApiKey(scorer.userId);
  if (!apiKey) {
    throw new LeadScoringError("Falta configurar la clave de Google IA");
  }

  // Respuestas predefinidas de plantilla: Meta manda el toque de un botón
  // QUICK_REPLY como messageType "button" (o "interactive" si vino de una
  // respuesta interactiva); además se compara el texto contra los botones de
  // las plantillas enviadas a este chat, por si el tipo no vino marcado.
  const quickReplies = await getTemplateQuickReplies(chatId);
  const quickReplyKeys = new Set(quickReplies.map(normalizeReply));
  const isPredefined = (m: (typeof messages)[number]) =>
    m.direction === "INBOUND" &&
    (m.messageType === "button" ||
      ((m.messageType === "text" || m.messageType === "interactive") &&
        quickReplyKeys.has(normalizeReply(m.body ?? ""))));

  const inboundMessages = messages.filter((m) => m.direction === "INBOUND");
  const predefinedCount = inboundMessages.filter(isPredefined).length;
  const onlyPredefined = predefinedCount > 0 && predefinedCount === inboundMessages.length;

  // Las notas de voz van con su transcripción (audio-transcribe-worker): antes
  // llegaban como "[audio]" y un lead que hablaba por audio se calificaba como
  // si no hubiera dicho nada. Las plantillas de campaña se marcan aparte para
  // que el modelo no lea un envío masivo sin respuesta como desinterés.
  const transcript = messages
    .map((m) => {
      if (m.direction === "INBOUND") {
        if (m.messageType === "audio" && m.transcription?.trim()) {
          return `Lead (nota de voz): ${m.transcription.trim()}`;
        }
        const text = m.caption ?? m.body ?? `[${m.messageType}]`;
        return isPredefined(m) ? `Lead ${PREDEFINED_TAG}: ${text}` : `Lead: ${text}`;
      }
      const text = m.caption ?? m.body ?? `[${m.messageType}]`;
      const automated = m.messageType === "template" || m.campaignId !== null || m.leadSheetSourceId !== null;
      return automated ? `Agente (plantilla automática): ${text}` : `Agente: ${text}`;
    })
    .join("\n");

  const client = getAIProvider(apiKey);
  const result = await completeWithTransientRetry(() =>
    client.complete({
      model: scorer.model,
      temperature: 0.2,
      // Gemini 2.5+/3 "piensan" por defecto y ese razonamiento consume el mismo
      // maxOutputTokens que la respuesta. Con 600, el pensamiento se comía casi
      // todo el presupuesto y el JSON (summary de 3-5 líneas + details) salía
      // truncado o vacío → "La IA no devolvió un resultado válido" en cada chat.
      maxTokens: 8192,
      messages: [
        { role: "system", content: wrapUserPrompt(scorer.systemPrompt) },
        { role: "system", content: JSON_CONTRACT },
        ...(predefinedCount > 0 || quickReplies.length > 0
          ? [{ role: "system" as const, content: templateRepliesNote(quickReplies) }]
          : []),
        // slice(-12000): si hay que recortar, se pierde el inicio de la
        // conversación, nunca el final (lo más reciente).
        { role: "user", content: transcript.slice(-12000) },
      ],
    })
  );

  const parsed = parseScoreResponse(result.content);
  if (!parsed) {
    console.warn(
      `[lead-scoring] Respuesta no parseable (chat ${chatId}, modelo ${scorer.model}, ` +
        `tokens de salida ${result.usage?.completionTokens ?? "?"}): ${JSON.stringify(result.content.slice(0, 300))}`,
    );
    throw new LeadScoringError("La IA no devolvió un resultado válido");
  }

  // Red de seguridad: la instrucción del prompt no es infalible. Si lo único
  // que el lead hizo fue tocar botones predefinidos de la plantilla, ninguna
  // fase por encima de "frio" es defendible (ni "interesado", que exige
  // conversación real) — se baja aquí en vez de confiar solo en el modelo.
  if (onlyPredefined && parsed.label !== "descartado" && parsed.label !== "frio") {
    parsed.label = "frio";
    parsed.score = Math.min(parsed.score, 10);
  }
  if (onlyPredefined && parsed.label === "frio") {
    parsed.score = Math.max(1, Math.min(parsed.score, 15));
  }

  const leadScore = await prisma.wALeadScore.upsert({
    where: { chatId_scorerId: { chatId, scorerId: scorer.id } },
    create: {
      chatId,
      scorerId: scorer.id,
      score: parsed.score,
      label: parsed.label,
      summary: parsed.summary,
      reasons: JSON.stringify(parsed.reasons),
      details: parsed.details as object,
      model: scorer.model,
    },
    update: {
      score: parsed.score,
      label: parsed.label,
      summary: parsed.summary,
      reasons: JSON.stringify(parsed.reasons),
      details: parsed.details as object,
      model: scorer.model,
    },
    include: { scorer: { select: { id: true, name: true } } },
  });

  // El nombre real detectado en conversación se guarda aparte de Contact.name
  // (que viene del CSV/hoja de origen y no debe tocarse) — se propaga siempre
  // que el modelo lo detecte, sin importar la calificación resultante.
  if (parsed.details?.nombre_real) {
    const chat = await prisma.wAChat.findUnique({ where: { id: chatId }, select: { contactId: true } });
    if (chat?.contactId) {
      await prisma.contact.update({
        where: { id: chat.contactId },
        data: { realName: parsed.details.nombre_real },
      });
    }
  }

  if (result.usage) {
    const promptTokens = result.usage.promptTokens;
    const completionTokens = result.usage.completionTokens;
    const totalTokens = promptTokens + completionTokens;
    const cost = await estimateCost(scorer.model, promptTokens, completionTokens);

    await prisma.wALeadScorerUsage.create({
      data: {
        scorerId: scorer.id,
        waChatId: chatId,
        model: scorer.model,
        promptTokens,
        completionTokens,
        totalTokens,
        estimatedCost: cost,
      },
    });
  }

  return leadScore;
}

function stringOrNull(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

function stringArray(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string").slice(0, max);
}

function parseDetails(raw: unknown): ScoreDetails {
  const d = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    tipo_lead: stringOrNull(d.tipo_lead),
    necesidad_principal: stringOrNull(d.necesidad_principal),
    contexto_negocio: stringOrNull(d.contexto_negocio),
    senales_compra: stringArray(d.senales_compra, 3),
    objeciones_dudas: stringArray(d.objeciones_dudas, 3),
    nivel_interaccion: stringOrNull(d.nivel_interaccion),
    tono_interes: stringOrNull(d.tono_interes),
    proximos_pasos: stringArray(d.proximos_pasos, 5),
    nombre_real: stringOrNull(d.nombre_real),
    producto_interes: stringOrNull(d.producto_interes),
    urgencia: stringOrNull(d.urgencia),
    presupuesto: stringOrNull(d.presupuesto),
  };
}

function parseScoreResponse(raw: string): { score: number; label: string; summary: string; reasons: string[]; details: ScoreDetails } | null {
  try {
    // Prefer the fenced ```json block we asked for — falls back to a greedy
    // {...} match for models that ignore the fencing instruction.
    const fencedMatch = raw.match(/```json\s*([\s\S]*?)```/);
    const jsonMatch = fencedMatch ? fencedMatch[1] : raw.match(/\{[\s\S]*\}/)?.[0];
    if (!jsonMatch) return null;
    const data = JSON.parse(jsonMatch);

    let score = Math.max(0, Math.min(100, Math.round(Number(data.score))));
    if (Number.isNaN(score)) return null;

    const label = VALID_LABELS.includes(data.label) ? data.label : labelFromScore(score);
    if (label === "descartado") score = 0;

    const summary = typeof data.summary === "string" ? data.summary : "";
    const reasons = Array.isArray(data.reasons) ? data.reasons.filter((r: unknown) => typeof r === "string") : [];
    const details = parseDetails(data.details);

    if (!summary) return null;

    return { score, label, summary, reasons, details };
  } catch {
    return null;
  }
}
