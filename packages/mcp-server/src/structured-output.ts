import { isInputRequiredResult, type CacheHint, type ServerContext } from "@modelcontextprotocol/server";

/**
 * Salida estructurada (`outputSchema` + `structuredContent`, MCP 2025-06-18) de las herramientas de lectura y
 * de repaso, y pistas de caché de los listados (MCP 2026-07-28).
 *
 * Qué se emite según la versión del protocolo de cada petición:
 * - 2025-06-18 o posterior (también 2025-11-25, la última que admite Gemini, y 2026-07-28): `outputSchema` en
 *   `tools/list` y `structuredContent` en el resultado.
 * - Anterior (2025-03-26, o una petición HTTP sin cabecera `MCP-Protocol-Version`, que la especificación manda
 *   tomar por 2025-03-26): nada nuevo; esos clientes no conocen los campos.
 *
 * En todas, el texto (`content`) sigue siendo el JSON de siempre: Gemini aún no lee `structuredContent` y pide
 * los datos serializados en el texto, y los clientes anteriores solo leen el texto. Por eso los esquemas son
 * abiertos (sin `additionalProperties: false`) y solo exigen lo que la herramienta siempre devuelve: un campo
 * nuevo no rompe la validación de ningún cliente. Las listas van envueltas en un objeto (`notebooks`, `ideas`)
 * porque `structuredContent` tiene que serlo en 2025; el texto conserva la lista.
 *
 * `get_learning_context` no la lleva a propósito: su resultado se lee antes de explicar y duplicarlo en
 * `structuredContent` gasta contexto sin aportar nada (se quitó por rendimiento).
 *
 * Se añaden con middleware y no al registrar cada herramienta: así el SDK no convierte en error un resultado
 * válido si un cliente antiguo no admite el campo, y las herramientas siguen escritas como antes.
 */

type Schema = Record<string, unknown>;

const str: Schema = { type: "string" };
const strOrNull: Schema = { type: ["string", "null"] };
const count: Schema = { type: "integer", minimum: 0 };
const bool: Schema = { type: "boolean" };
const anyObject: Schema = { type: "object" };
const arrayOf = (items: Schema): Schema => ({ type: "array", items });
const object = (properties: Record<string, Schema>, required: string[] = [], nullable = false): Schema => ({
  type: nullable ? ["object", "null"] : "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
});

const pace: Schema = { type: "string", enum: ["light", "deep"] };
const media = arrayOf(anyObject);
const removedFromQueue = arrayOf(object({ ideaId: str, reason: str }, ["ideaId", "reason"]));
const progress = object({ answered: count, remaining: count }, ["answered", "remaining"]);
/** La pregunta de un repaso con la respuesta oculta: nunca lleva respuesta ni título. */
const question = object(
  { form: str, prompt: str, media, pace, bridge: bool, isNew: bool, lapses: count, failuresInSession: count },
  ["form", "prompt", "pace", "isNew", "lapses", "failuresInSession"],
  true,
);
const sessionStep = { session: strOrNull, sessionFinished: bool, question, progress, removedFromQueue };

/** `note`: campo para el segundo texto del resultado. Hay clientes que solo pasan `structuredContent` al modelo. */
const OUTPUT_SCHEMAS: Record<string, { schema: Schema; wrap?: string; note?: string }> = {
  list_notebooks: {
    wrap: "notebooks",
    note: "guidance",
    schema: object(
      {
        notebooks: arrayOf(
          object(
            { id: str, title: str, description: str, language: str, ideas: count, due: count, new: count, inbox: count },
            ["id", "title", "language", "ideas", "due", "new", "inbox"],
          ),
        ),
        guidance: str,
      },
      ["notebooks"],
    ),
  },
  list_ideas: {
    wrap: "ideas",
    schema: object(
      {
        ideas: arrayOf(
          object(
            {
              id: str,
              notebookId: str,
              title: str,
              topics: arrayOf(str),
              forms: arrayOf(str),
              links: arrayOf(anyObject),
              status: str,
              archivedFrom: str,
              phase: str,
              due: str,
            },
            // Lo que hace falta para buscar duplicados. El resto se sigue enviando, pero deja de prometerse para
            // poder quitarlo: los clientes validan cada resultado con el esquema que guardaron, así que solo se
            // puede dejar de enviar cuando ya no quede ninguno con la lista anterior, que lo exigía todo.
            ["id", "title", "topics", "status"],
          ),
        ),
      },
      ["ideas"],
    ),
  },
  get_ideas: {
    schema: object(
      {
        ideas: arrayOf(
          object(
            {
              id: str,
              notebookId: str,
              title: str,
              rubric: arrayOf(str),
              topics: arrayOf(str),
              cards: arrayOf(anyObject),
              links: arrayOf(anyObject),
              status: str,
              archivedFrom: str,
              phase: str,
              updatedAt: strOrNull,
            },
            ["id", "notebookId", "title", "rubric", "topics", "cards", "links", "status", "phase", "updatedAt"],
          ),
        ),
        missing: arrayOf(str),
      },
      ["ideas", "missing"],
    ),
  },
  list_inbox: {
    schema: object(
      {
        ideas: arrayOf(
          object(
            {
              id: str,
              notebookId: str,
              title: str,
              rubric: arrayOf(str),
              topics: arrayOf(str),
              cards: arrayOf(anyObject),
              conversationTitle: str,
              createdAt: str,
              updatedAt: strOrNull,
              firstReviewFrom: str,
            },
            ["id", "notebookId", "title", "rubric", "topics", "cards", "createdAt", "updatedAt", "firstReviewFrom"],
          ),
        ),
        total: count,
        hasMore: bool,
      },
      ["ideas", "total", "hasMore"],
    ),
  },
  get_stats: {
    schema: object(
      {
        notebooks: count,
        ideas: count,
        active: count,
        inbox: count,
        cards: count,
        reviews: count,
        streak: { type: ["object", "null"] },
        progress: { type: ["object", "null"] },
        weekly: { type: ["object", "null"] },
        retention: { type: ["number", "null"] },
        calibration: { type: ["object", "null"] },
      },
      ["notebooks", "ideas", "active", "inbox", "cards", "reviews", "streak", "progress", "weekly", "retention", "calibration"],
    ),
  },
  start_review: {
    schema: object(
      { pace, ...sessionStep, totalDue: count, hasMoreDue: bool, estimatedMinutes: { type: "number", minimum: 0 }, empty: anyObject },
      // Con la vista de MCP Apps, "session" y "question" van solo en "_meta" (para la vista, no para el modelo).
      ["pace"],
    ),
  },
  reveal_answer: {
    schema: object(
      {
        session: strOrNull,
        form: str,
        prompt: str,
        answer: str,
        answerMedia: media,
        title: str,
        rubric: arrayOf(str),
        skipped: bool,
        reason: str,
        sessionFinished: bool,
        question,
        progress,
        removedFromQueue,
      },
      ["session"],
    ),
  },
  submit_grade: {
    schema: object(
      {
        recorded: bool,
        reviewId: str,
        duplicate: bool,
        nextDue: str,
        phase: str,
        feedback: anyObject,
        repeatGap: count,
        reason: str,
        ...sessionStep,
      },
      ["recorded", "session"],
    ),
  },
  resume_review: {
    schema: object(
      { resumed: bool, pace, startedAt: strOrNull, ...sessionStep, empty: object({ reason: str }, ["reason"]) },
      [],
    ),
  },
};

/** Herramientas con salida estructurada. */
export const STRUCTURED_TOOLS: readonly string[] = Object.keys(OUTPUT_SCHEMAS);

/** Esquema de salida de una herramienta, si tiene. */
export function outputSchemaFor(tool: string): Schema | undefined {
  return Object.hasOwn(OUTPUT_SCHEMAS, tool) ? OUTPUT_SCHEMAS[tool]!.schema : undefined;
}

/**
 * Si la petición admite salida estructurada: la versión del protocolo va en el sobre de cada petición desde
 * 2026-07-28; en las de 2025 la da `fallbackVersion` (la cabecera HTTP o la negociada por stdio).
 */
export function wantsStructuredOutput(ctx: ServerContext | undefined, fallbackVersion: string | undefined): boolean {
  const envelope = (ctx?.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const declared = envelope["io.modelcontextprotocol/protocolVersion"];
  const version = typeof declared === "string" ? declared : fallbackVersion;
  return typeof version === "string" && version >= "2025-06-18";
}

/** Añade `outputSchema` a las herramientas de `tools/list` que lo tienen. */
export function withOutputSchema<T extends Record<string, unknown>>(tool: T): T {
  const schema = typeof tool.name === "string" ? outputSchemaFor(tool.name) : undefined;
  return schema && !tool.outputSchema ? { ...tool, outputSchema: schema } : tool;
}

/**
 * Añade `structuredContent` al resultado correcto de una herramienta con salida estructurada, a partir del JSON
 * de su texto (que no cambia). Los errores, los formularios pendientes y lo que ya trae `structuredContent` se
 * quedan como están.
 */
export function withStructuredContent(tool: string, result: unknown): unknown {
  if (!Object.hasOwn(OUTPUT_SCHEMAS, tool) || !result || typeof result !== "object") return result;
  const r = result as { isError?: boolean; structuredContent?: unknown; content?: unknown };
  if (r.isError === true || r.structuredContent !== undefined || isInputRequiredResult(result)) return result;
  const first = Array.isArray(r.content) ? (r.content[0] as { type?: unknown; text?: unknown } | undefined) : undefined;
  if (first?.type !== "text" || typeof first.text !== "string") return result;
  let value: unknown;
  try {
    value = JSON.parse(first.text);
  } catch {
    return result;
  }
  const { wrap, note } = OUTPUT_SCHEMAS[tool]!;
  if (Array.isArray(value) && wrap) value = { [wrap]: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  const second = note ? (r.content as { type?: unknown; text?: unknown }[])[1] : undefined;
  if (note && second?.type === "text") value = { ...value, [note]: second.text };
  return { ...r, structuredContent: value };
}

/**
 * Pistas de caché de los resultados que la especificación 2026-07-28 deja guardar. Los listados de
 * herramientas y prompts y `server/discover` no llevan datos de la persona, pero pueden cambiar con la cuenta
 * (herramientas en pruebas, permisos del token): por eso solo los guarda el propio cliente (`private`), una
 * hora. Los resultados de `tools/call` no son cacheables en la especificación, y los datos de la persona nunca
 * van en un resultado compartido.
 */
export const RESULT_CACHE_HINTS: Partial<Record<"tools/list" | "prompts/list" | "server/discover", CacheHint>> = {
  "tools/list": { ttlMs: 3_600_000, cacheScope: "private" },
  "prompts/list": { ttlMs: 3_600_000, cacheScope: "private" },
  "server/discover": { ttlMs: 3_600_000, cacheScope: "private" },
};
