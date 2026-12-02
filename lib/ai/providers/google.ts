import { GoogleGenerativeAI, FunctionCallingMode } from "@google/generative-ai";
import type { EmbedContentRequest, FunctionDeclarationSchema } from "@google/generative-ai";
import type {
  AICompletionParams,
  AICompletionResponse,
  AIEmbeddingParams,
  AIEmbeddingResponse,
  AIMessage,
  AIToolCall,
  ContentPart,
} from "../types";

// gemini-embedding-2 defaults to 3072 dims; outputDimensionality truncates it
// (Matryoshka Representation Learning — the API re-normalizes automatically)
// down to the 768 this project's pgvector column expects. The installed SDK
// version's EmbedContentRequest type predates this field, but the REST API
// accepts it — verified directly against the live embedContent endpoint.
const EMBEDDING_OUTPUT_DIMENSIONALITY = 768;
type EmbedContentRequestWithDimensionality = EmbedContentRequest & {
  outputDimensionality?: number;
};

type GooglePart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

type GoogleRole = "user" | "model";

// Gemini exige que `functionResponse.response` sea un objeto — un tool que
// devuelve un primitivo (string/number/bool) o un array se envuelve, nunca se
// manda tal cual.
function toFunctionResponsePayload(result: unknown): Record<string, unknown> {
  if (result !== null && typeof result === "object" && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  return { value: result };
}

function toParts(content: AIMessage["content"]): GooglePart[] {
  if (typeof content === "string") return [{ text: content }];

  return (content as ContentPart[]).map((p) => {
    if (p.type === "text") return { text: p.text };
    // data URI scheme: data:<mime>;base64,<data> — inlineData itself is mime-agnostic,
    // it works the same for an image_url or audio_url part.
    //
    // El <mime> puede traer parámetros propios (p. ej. WhatsApp siempre manda
    // notas de voz como "audio/ogg; codecs=opus") — eso agrega un ";" extra
    // ANTES del ";base64," real. Un regex que exige ";base64," justo después
    // del primer ";" (como el que había aquí) nunca hace match para ese caso:
    // cae al fallback de abajo y el audio se descarta por completo — Gemini
    // nunca recibe los bytes, solo el prompt de texto. Bug real, no teórico:
    // toda nota de voz de WhatsApp entraba por acá y el bot/transcriptor
    // "escuchaba" nada. `(.+)` es voraz, así que hace backtrack hasta el
    // ÚLTIMO ";base64," literal — corta correctamente aunque el mime tenga
    // sus propios ";" — y luego se limpia a solo el tipo base porque
    // inlineData.mimeType de Gemini espera "audio/ogg", no el Content-Type
    // completo con parámetros.
    const url = p.type === "image_url" ? p.image_url.url : p.audio_url.url;
    const match = url.match(/^data:(.+);base64,(.+)$/);
    if (match) {
      const mimeType = match[1].split(";")[0].trim();
      return { inlineData: { mimeType, data: match[2] } };
    }
    // Plain URL isn't supported by inlineData (which expects raw bytes); skip silently.
    return { text: "[contenido no embebido]" };
  });
}

export function createGoogleClient(apiKey: string) {
  const genAI = new GoogleGenerativeAI(apiKey);

  async function complete(params: AICompletionParams): Promise<AICompletionResponse> {
    // Callers (bot-worker's RAG/campaign-context/summary injections, the lead
    // scorer's business-prompt + JSON-contract pair) may push several
    // system-role messages. Concatenate all of them — picking only the first
    // silently dropped the rest, which is how the lead scorer's JSON-format
    // instruction went missing and Gemini's replies failed to parse.
    const systemTexts = params.messages
      .filter((m) => m.role === "system" && typeof m.content === "string")
      .map((m) => m.content as string);
    const systemText = systemTexts.length > 0 ? systemTexts.join("\n\n") : undefined;

    // systemInstruction must be set here, on getGenerativeModel(). The SDK only
    // runs its string->Content formatting on this value; if passed to
    // startChat() instead it silently overrides the formatted value with the
    // raw, unformatted one and the REST API rejects it.
    const model = genAI.getGenerativeModel({
      // Quita el prefijo "google/" (convención de OpenRouter que ya no existe
      // desde 2026-08, pero filas legacy en la BD pueden conservarlo).
      model: params.model.replace(/^google\//, ""),
      systemInstruction: systemText,
      ...(params.tools?.length
        ? {
            // El SDK tipa `parameters` como su propio FunctionDeclarationSchema
            // (subset de JSON Schema) — los tools del agente ya validan contra
            // JSON Schema estándar en el registry, así que el cast es seguro:
            // solo serializa hacia la REST API, no hay lógica del SDK que
            // dependa de los tipos exactos de este campo.
            tools: [{
              functionDeclarations: params.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters as unknown as FunctionDeclarationSchema,
              })),
            }],
            toolConfig: {
              functionCallingConfig: {
                mode: params.toolChoice === "none" ? FunctionCallingMode.NONE : FunctionCallingMode.AUTO,
              },
            },
          }
        : {}),
    });

    const nonSystem = params.messages.filter((m) => m.role !== "system");

    const history = nonSystem.map((m) => {
      if (m.role === "assistant" && m.toolCalls?.length) {
        return {
          role: "model" as GoogleRole,
          // thoughtSignature va SIBLING a functionCall dentro de la misma parte
          // (no anidado) — Gemini 3 rechaza con 400 una parte functionCall
          // replayada en el historial si le falta (ver AIToolCall.thoughtSignature).
          // Ausente en Gemini 2.x, así que se omite si no vino.
          parts: m.toolCalls.map((tc) => ({
            functionCall: { name: tc.name, args: tc.arguments },
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          })),
        };
      }
      if (m.role === "tool" && m.toolResults?.length) {
        // Los N resultados de un turno se agrupan en un solo Content role:"user".
        // La API de Gemini dejó de aceptar role:"function" (dic-2026: 400 "Role
        // 'function' is not supported. Please use a valid role: user, model") —
        // las respuestas de herramientas van como partes functionResponse de un
        // turno "user", igual que en el SDK nuevo (@google/genai).
        return {
          role: "user" as GoogleRole,
          parts: m.toolResults.map((tr) => ({
            functionResponse: { name: tr.name, response: toFunctionResponsePayload(tr.result) },
          })),
        };
      }
      return {
        role: (m.role === "assistant" ? "model" : "user") as GoogleRole,
        parts: toParts(m.content),
      };
    });

    // Gemini requires the first entry of `history` to have role "user" — it rejects the
    // call outright otherwise ("First content should be with role 'user', got model").
    // bot-worker's RECENT-memory window just takes the N most recent messages regardless
    // of pairing, so the oldest kept message can legitimately be the bot's own outbound
    // message (a campaign send, or a human agent reply before the bot took over — the
    // window starts mid-exchange). Dropping those leading turns silently threw away real
    // content the bot needs (e.g. what a campaign actually said) — instead, prepend one
    // synthetic user turn so the real history survives intact and Gemini's constraint is
    // still satisfied.
    const priorHistory = history.slice(0, -1);
    const needsLeadingUser = priorHistory.length > 0 && priorHistory[0].role !== "user";
    const trimmedHistory = needsLeadingUser
      ? [{ role: "user" as GoogleRole, parts: [{ text: "(inicio de la conversación)" }] }, ...priorHistory]
      : priorHistory;

    // generateContent con el historial completo en vez de startChat()+sendMessage():
    // el ChatSession del SDK (@google/generative-ai 0.24) re-etiqueta cualquier
    // functionResponse con role:"function" y valida que un turno "user" no traiga
    // functionResponse, así que no hay forma de mandar el rol que la API exige
    // ahora. Sin el ChatSession el contenido va tal cual lo armamos aquí.
    const lastMsg = history[history.length - 1];
    const contents = [...trimmedHistory, lastMsg ?? { role: "user" as GoogleRole, parts: [{ text: "" }] }];
    const result = await model.generateContent({
      contents,
      generationConfig: {
        temperature: params.temperature ?? 0.7,
        maxOutputTokens: params.maxTokens ?? 1024,
      },
    });

    const usage = result.response.usageMetadata
      ? {
          promptTokens: result.response.usageMetadata.promptTokenCount,
          completionTokens:
            result.response.usageMetadata.candidatesTokenCount ??
            result.response.usageMetadata.totalTokenCount -
              result.response.usageMetadata.promptTokenCount,
        }
      : undefined;

    let text: string;
    let toolCalls: AIToolCall[] | undefined;
    try {
      // Mantiene la validación de bloqueos del SDK, pero NO usa su texto:
      // .text() concatena también partes thought:true y código ejecutable.
      // Solo las partes de texto público pueden salir del proveedor.
      result.response.text();
      const rawParts = (result.response.candidates?.[0]?.content?.parts ?? []) as Array<{
        text?: string;
        thought?: boolean;
        functionCall?: unknown;
        thoughtSignature?: string;
      }>;
      text = rawParts
        .filter((part) => part.thought !== true && typeof part.text === "string")
        .map((part) => part.text)
        .join("");

      // Gemini no da un id por function call — se sintetiza `${name}_${index}`
      // (único dentro de la respuesta, que es todo lo que necesita el orchestrator
      // para emparejar cada AIToolResult de vuelta con su llamada).
      const calls = result.response.functionCalls();
      // functionCalls() (el helper de conveniencia del SDK) descarta thoughtSignature
      // — hay que releerlo de las partes crudas de la respuesta. Mismo orden que
      // functionCalls() (ambos recorren candidates[0].content.parts en secuencia
      // filtrando solo las que traen functionCall), así que emparejar por índice
      // es seguro. Campo nuevo de Gemini 3 (ver AIToolCall.thoughtSignature) — el
      // SDK instalado no lo tipa todavía, de ahí el cast.
      const signatures = rawParts.filter((p) => p.functionCall).map((p) => p.thoughtSignature);
      toolCalls = calls?.length
        ? calls.map((c, i) => ({
            id: `${c.name}_${i}`,
            name: c.name,
            arguments: c.args as Record<string, unknown>,
            thoughtSignature: signatures[i],
          }))
        : undefined;
    } catch (err) {
      // Gemini bloquea contenido puntual por seguridad (ej. "PROHIBITED_CONTENT")
      // lanzando desde .text()/.functionCalls() en vez de devolver algo vacío —
      // sin este catch, el bloqueo de UN turno se propagaba como error genérico
      // hasta bot-worker.ts, que agota sus 3 reintentos y marca el bot entero
      // como status ERROR (deja de responder en TODAS las cuentas vinculadas
      // hasta reactivación manual, por un bloqueo de un solo mensaje). content
      // vacío deja que el guardrail de "respuesta vacía" de generate-reply.ts
      // sustituya un mensaje de espera seguro para ESTE turno nada más.
      console.warn("[ai/google] Respuesta bloqueada o no disponible:", err instanceof Error ? err.message : err);
      text = "";
    }

    return { content: text, toolCalls, usage };
  }

  async function generateEmbeddings(params: AIEmbeddingParams): Promise<AIEmbeddingResponse> {
    const inputs = Array.isArray(params.input) ? params.input : [params.input];
    const model = genAI.getGenerativeModel({ model: params.model.replace(/^google\//, "") });

    const embeddings: number[][] = [];

    for (const input of inputs) {
      const request: EmbedContentRequestWithDimensionality = {
        content: { role: "user", parts: [{ text: input }] },
        outputDimensionality: EMBEDDING_OUTPUT_DIMENSIONALITY,
      };
      const result = await model.embedContent(request);
      embeddings.push(result.embedding.values ?? []);
    }

    return { embeddings };
  }

  return { complete, generateEmbeddings };
}
