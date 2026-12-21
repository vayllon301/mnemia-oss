import {
  CLIENT_CAPABILITIES_META_KEY,
  type CallToolResult,
  type McpServer,
  type RegisteredTool,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { FailureReason, Grade, Id, Timestamp } from "@mnemia/format";
import type { Store } from "../store.js";
import { INBOX_SCRIPT } from "./inbox.js";
import { PROGRESS_SCRIPT } from "./progress.js";
import { REVIEW_SCRIPT } from "./review.js";
import { appDocument, MCP_APP_MIME } from "./runtime.js";

/**
 * MCP Apps (extensión `io.modelcontextprotocol/ui`, especificación 2026-01-26): interfaz de Mnemia dentro del chat.
 *
 * - Tres páginas como recursos `ui://` (repaso, bandeja y progreso), enlazadas desde `start_review`, `list_inbox`,
 *   `add_ideas` y `get_stats` con `_meta.ui.resourceUri`.
 * - Herramientas que solo puede llamar la página (`_meta.ui.visibility: ["app"]`): calificar, aceptar y archivar.
 *   La pulsación de la persona en la página es la decisión, así que no abren el formulario de la persona.
 * - ChatGPT habla el mismo puente; se añaden además sus claves de compatibilidad documentadas (`openai/*`).
 */

export { MCP_APP_MIME, MCP_APPS_PROTOCOL_VERSION } from "./runtime.js";
export { APP_LANGUAGES, APP_TEXTS } from "./i18n.js";

/** Identificador de la extensión MCP Apps en las capacidades del cliente. */
export const UI_EXTENSION_ID = "io.modelcontextprotocol/ui";
/** Clave de "_meta" con lo que un resultado lleva solo para la vista (lo une a sus datos `M.data` en runtime.ts). */
export const VIEW_META_KEY = "app.mnemia/view";

export type AppName = "review" | "inbox" | "progress";

export const APP_URIS: Readonly<Record<AppName, string>> = {
  review: "ui://mnemia/review.html",
  inbox: "ui://mnemia/inbox.html",
  progress: "ui://mnemia/progress.html",
};

const APP_INFO: Record<AppName, { title: string; description: string; script: string }> = {
  review: {
    title: "Mnemia review",
    description: "Interactive review: the person answers, reveals the answer and grades it.",
    script: REVIEW_SCRIPT,
  },
  inbox: {
    title: "Mnemia inbox",
    description: "Proposed ideas with their cards, to accept or archive.",
    script: INBOX_SCRIPT,
  },
  progress: {
    title: "Mnemia progress",
    description: "Streak, retention, weekly summary and first attempts by form.",
    script: PROGRESS_SCRIPT,
  },
};

/** Herramientas que solo llama la página: nunca las ve el modelo de un cliente con MCP Apps. */
export const APP_ONLY_TOOLS = ["app_submit_grade", "app_accept_ideas", "app_archive_ideas"] as const;
const APP_ONLY = new Set<string>(APP_ONLY_TOOLS);

export interface MnemiaAppsOptions {
  /**
   * Orígenes `https://` desde los que las páginas pueden cargar las imágenes de las tarjetas (la CSP del recurso,
   * `resourceDomains`). Por defecto ninguno: sin ellos, una imagen enseña su texto alternativo.
   */
  mediaOrigins?: readonly string[];
}

/**
 * Lo que se sabe del cliente de esta petición: `yes` o `no` si declaró (o no) la extensión, `unknown` si no hay
 * forma de saberlo (protocolo anterior al 2026-07-28 servido sin estado, donde cada petición llega sin el
 * `initialize` del cliente).
 */
export type UiSupport = "yes" | "no" | "unknown";

function declaresUi(capabilities: unknown): boolean {
  const extensions = (capabilities as { extensions?: unknown } | undefined)?.extensions;
  if (!extensions || typeof extensions !== "object") return false;
  const declared = (extensions as Record<string, unknown>)[UI_EXTENSION_ID];
  if (!declared || typeof declared !== "object" || Array.isArray(declared)) return false;
  const types = (declared as { mimeTypes?: unknown }).mimeTypes;
  return !Array.isArray(types) || types.includes(MCP_APP_MIME);
}

export function uiSupport(
  server: McpServer,
  ctx: ServerContext | undefined,
  fallbackProtocolVersion?: string,
): UiSupport {
  const envelope = (ctx?.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const version = envelope["io.modelcontextprotocol/protocolVersion"];
  if (typeof version === "string" && version >= "2026-07-28") {
    return declaresUi(envelope[CLIENT_CAPABILITIES_META_KEY]) ? "yes" : "no";
  }
  // Protocolo anterior: las capacidades del `initialize`, si esta conexión lo vio (stdio o HTTP con sesión).
  const legacy = server.server.getClientCapabilities();
  if (legacy) return declaresUi(legacy) ? "yes" : "no";
  const fallback = fallbackProtocolVersion ?? server.server.getNegotiatedProtocolVersion();
  if (typeof fallback === "string" && fallback < "2025-06-18") return "no";
  return "unknown";
}

/** El mismo contexto, pero sin formularios: la decisión de la persona ya viene de su pulsación en la página. */
function withoutForms(ctx: ServerContext): ServerContext {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  if (!envelope) return ctx;
  const caps = (envelope[CLIENT_CAPABILITIES_META_KEY] ?? {}) as Record<string, unknown>;
  const { elicitation: _forms, ...rest } = caps;
  const mcpReq = Object.create(ctx.mcpReq, {
    envelope: { value: { ...envelope, [CLIENT_CAPABILITIES_META_KEY]: rest }, enumerable: true },
  }) as ServerContext["mcpReq"];
  return Object.create(ctx, { mcpReq: { value: mcpReq, enumerable: true } }) as ServerContext;
}

function validOrigins(origins: readonly string[] | undefined): string[] {
  const out = new Set<string>();
  for (const raw of origins ?? []) {
    try {
      const url = new URL(raw);
      if (url.protocol === "https:" && url.origin === raw.replace(/\/$/, "")) out.add(url.origin);
      else console.error(`Mnemia apps: ignoring media origin ${raw} (expected an https origin such as https://media.example.com)`);
    } catch {
      console.error(`Mnemia apps: ignoring media origin ${raw} (not a URL)`);
    }
  }
  return [...out];
}

const text = (value: string) => ({ type: "text" as const, text: value });

// Lo lee el modelo: describe cómo funciona la vista, nunca su contenido.
const REVIEW_SHOWN =
  "Mnemia shows this review to the person in an interactive view: they try each question, reveal its answer and grade it there, and answers are never sent to you. Do not ask the questions or reveal answers in chat; the view tells you how the session went when it ends.";
const REVIEW_MAYBE_SHOWN =
  "Clients that render MCP Apps show this review to the person in Mnemia's interactive view, where they answer, reveal and grade each question themselves. If that view is shown in this conversation, do not also ask the questions in chat.";

const AppVersions = z
  .array(z.object({ id: Id, updatedAt: Timestamp.nullable().describe("Version shown in the view, or null") }))
  .min(1)
  .max(100)
  .describe("Ideas the person ticked, each with the version shown in the view");

const AppSubmitGradeSchema = z.object({
  session: z.string().min(1).max(64_000).describe("Opaque `session` of the review view"),
  grade: Grade.describe("Grade the person picked in the view"),
  failureReason: FailureReason.optional().describe('Reason the person picked for an "again" grade, if any'),
});
const AppIdeasSchema = z.object({ ideas: AppVersions });

function versionMap(ideas: readonly { id: string; updatedAt: string | null }[]) {
  const out: Record<string, string | null> = {};
  for (const { id, updatedAt } of ideas) {
    Object.defineProperty(out, id, { value: updatedAt, enumerable: true, writable: true, configurable: true });
  }
  return { ideaIds: [...new Set(ideas.map((i) => i.id))], expectedUpdatedAt: out };
}

export interface AppsSetup {
  enabled: boolean;
  /** `_meta` de una herramienta que abre una app. */
  toolMeta(app: AppName): Record<string, unknown> | undefined;
  /** Para la caché de `tools/list`: lo que cambia la lista según el cliente. */
  listMode(ctx: ServerContext | undefined): UiSupport;
  /** Quita de `tools/list` lo que el cliente no puede usar (sin MCP Apps: las herramientas de la app y su `_meta`). */
  filterTools<T extends Record<string, unknown>>(tools: T[], mode: UiSupport): T[];
  /** Resultado de `start_review`: datos para la vista en `structuredContent` y, para el modelo, solo lo que le toca. */
  reviewResult(ctx: ServerContext | undefined, payload: Record<string, unknown>, notebookId?: string): Promise<CallToolResult>;
  /** Registra las herramientas de la app sobre las que ya existen (misma lógica, sin formulario). */
  registerAppTools(tools: { submitGrade: RegisteredTool; acceptIdeas: RegisteredTool; archiveIdeas: RegisteredTool }): void;
}

const PAGE_CACHE = new Map<string, string>();
const cachedPage = (app: AppName, version: string): string => {
  const key = `${app}:${version}`;
  let html = PAGE_CACHE.get(key);
  if (!html) {
    html = appDocument({ name: app, title: APP_INFO[app].title, version, script: APP_INFO[app].script });
    PAGE_CACHE.set(key, html);
  }
  return html;
};

/**
 * Prepara las apps de un servidor: registra sus recursos y devuelve lo que necesitan las herramientas. Con
 * `options === false` no hay apps y todo queda como sin ellas.
 */
export function setupApps(
  server: McpServer,
  deps: { store: Store; version: string; options?: MnemiaAppsOptions | false | undefined; protocolVersion?: string | undefined },
): AppsSetup {
  const { store, version, protocolVersion } = deps;
  const json = (value: unknown): CallToolResult => ({ content: [text(JSON.stringify(value))] });
  if (deps.options === false) {
    return {
      enabled: false,
      toolMeta: () => undefined,
      listMode: () => "no",
      filterTools: (tools) => tools,
      reviewResult: async (_ctx, payload) => json(payload),
      registerAppTools: () => {},
    };
  }
  const origins = validOrigins(deps.options?.mediaOrigins);
  const page = (app: AppName) => cachedPage(app, version);
  const supportOf = (ctx: ServerContext | undefined) => uiSupport(server, ctx, protocolVersion);
  const resourceMeta = {
    ui: { prefersBorder: true, ...(origins.length > 0 ? { csp: { resourceDomains: origins } } : {}) },
    ...(origins.length > 0 ? { "openai/widgetCSP": { resource_domains: origins, connect_domains: [] } } : {}),
    "openai/widgetPrefersBorder": true,
  };

  for (const app of Object.keys(APP_URIS) as AppName[]) {
    const uri = APP_URIS[app];
    server.registerResource(
      `app_${app}`,
      uri,
      { title: APP_INFO[app].title, description: APP_INFO[app].description, mimeType: MCP_APP_MIME, _meta: resourceMeta },
      async () => ({ contents: [{ uri, mimeType: MCP_APP_MIME, text: page(app), _meta: resourceMeta }] }),
    );
  }

  // Para un cliente sin MCP Apps estas herramientas no existen: no salen en la lista y llamarlas falla igual.
  const notFound = (name: string): CallToolResult => ({ content: [text(`Tool ${name} not found`)], isError: true });
  const appToolMeta = {
    ui: { visibility: ["app"] },
    "openai/visibility": "private",
    "openai/widgetAccessible": true,
  };

  return {
    enabled: true,
    toolMeta(app) {
      const uri = APP_URIS[app];
      return { ui: { resourceUri: uri }, "ui/resourceUri": uri, "openai/outputTemplate": uri };
    },
    listMode: (ctx) => supportOf(ctx),
    filterTools(tools, mode) {
      if (mode !== "no") return tools;
      return tools
        .filter((tool) => !APP_ONLY.has(String(tool.name)))
        .map((tool) => {
          const meta = tool._meta as Record<string, unknown> | undefined;
          if (!meta) return tool;
          const kept = Object.fromEntries(
            Object.entries(meta).filter(([k]) => k !== "ui" && k !== "ui/resourceUri" && !k.startsWith("openai/")),
          );
          const { _meta: _dropped, ...rest } = tool;
          return (Object.keys(kept).length > 0 ? { ...rest, _meta: kept } : rest) as unknown as typeof tool;
        });
    },
    async reviewResult(ctx, payload, notebookId) {
      const mode = supportOf(ctx);
      if (mode === "no") return json(payload);
      const language = notebookId ? (await store.getNotebook(notebookId))?.language : undefined;
      const structuredContent = { ...payload, ...(language ? { language } : {}) };
      if (payload.session === null || payload.session === undefined) return { ...json(payload), structuredContent };
      if (mode === "unknown") return { content: [text(JSON.stringify(payload)), text(REVIEW_MAYBE_SHOWN)], structuredContent };
      // El cliente enseña la vista: el modelo no recibe la pregunta ni la sesión, solo cómo va. Algunos clientes
      // (ChatGPT) le pasan también "structuredContent", así que la sesión y la pregunta van solo en "_meta", que
      // recibe la vista y no el modelo.
      const { session, question, ...rest } = payload;
      return {
        content: [text(REVIEW_SHOWN), text(JSON.stringify(rest))],
        structuredContent: { ...rest, ...(language ? { language } : {}) },
        _meta: { [VIEW_META_KEY]: { session, question } },
      };
    },
    registerAppTools({ submitGrade, acceptIdeas, archiveIdeas }) {
      server.registerTool(
        "app_submit_grade",
        {
          title: "Grade from the review view",
          description:
            "Records the grade the person picked in Mnemia's review view for the current question of a hidden-answer review session, once its answer has been revealed, reschedules the idea with FSRS and returns the next question. Only the review view calls it.",
          inputSchema: AppSubmitGradeSchema,
          annotations: { title: "Grade from the review view", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          _meta: appToolMeta,
        },
        async (args, ctx) => {
          if (supportOf(ctx) === "no") return notFound("app_submit_grade");
          return (await submitGrade.handler(args as never, withoutForms(ctx))) as CallToolResult;
        },
      );
      server.registerTool(
        "app_accept_ideas",
        {
          title: "Accept ideas from the inbox view",
          description:
            "Accepts the inbox ideas the person ticked in Mnemia's inbox view, so that they become active and enter future review sessions. An idea whose version changed since the view loaded it is not accepted and comes back in `stale`. Only the inbox view calls it.",
          inputSchema: AppIdeasSchema,
          annotations: { title: "Accept ideas from the inbox view", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          _meta: appToolMeta,
        },
        async ({ ideas }, ctx) => {
          if (supportOf(ctx) === "no") return notFound("app_accept_ideas");
          return (await acceptIdeas.handler(versionMap(ideas) as never, withoutForms(ctx))) as CallToolResult;
        },
      );
      server.registerTool(
        "app_archive_ideas",
        {
          title: "Archive ideas from the inbox view",
          description:
            "Archives the inbox ideas the person ticked in Mnemia's inbox view, so that they stay out of review sessions. An idea whose version changed or that already left the inbox since the view loaded it is not archived and comes back in `stale`. Only the inbox view calls it.",
          inputSchema: AppIdeasSchema,
          annotations: { title: "Archive ideas from the inbox view", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
          _meta: appToolMeta,
        },
        async ({ ideas }, ctx) => {
          if (supportOf(ctx) === "no") return notFound("app_archive_ideas");
          const args = { ...versionMap(ideas), expectedStatus: "inbox" as const };
          return (await archiveIdeas.handler(args as never, ctx)) as CallToolResult;
        },
      );
    },
  };
}
