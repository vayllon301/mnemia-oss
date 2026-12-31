import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, InMemoryTransport } from "@modelcontextprotocol/server";
import type { MediaHost } from "../media.js";
import { createSilgoriServer, type SilgoriServerOptions } from "../server.js";
import { memoryStore, type Store } from "../store.js";
import { MCP_APP_MIME } from "./runtime.js";
import { UI_EXTENSION_ID } from "./index.js";

/** Solo para pruebas: clientes MCP en cada modo de protocolo y un almacén con ideas en español. */

export const UI_CAPABILITIES = { extensions: { [UI_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME] } } };

export type FormReply = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

export interface ClientOptions {
  /** Declara la extensión MCP Apps. */
  ui?: boolean;
  /** Declara formularios y contesta cada uno con lo que devuelva. */
  form?: (params: { message: string; requestedSchema: unknown }) => FormReply;
  /**
   * `modern`: 2026-07-28 por HTTP (capacidades en cada petición). `stateless`: protocolo anterior por HTTP sin
   * estado (no se sabe qué declaró). `stateful`: protocolo anterior con conexión (se sabe por el `initialize`).
   */
  mode?: "modern" | "stateless" | "stateful";
  server?: SilgoriServerOptions;
}

export async function connectClient(store: Store, options: ClientOptions = {}) {
  const mode = options.mode ?? "modern";
  const capabilities = {
    ...(options.ui ? UI_CAPABILITIES : {}),
    ...(options.form ? { elicitation: { form: {} } } : {}),
  };
  const client = new Client(
    { name: "test-host", version: "0.0.0" },
    { capabilities, ...(mode === "modern" ? { versionNegotiation: { mode: "auto" as const } } : {}) },
  );
  const forms: { message: string; requestedSchema: unknown }[] = [];
  if (options.form) {
    const reply = options.form;
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = request.params as unknown as { message: string; requestedSchema: unknown };
      forms.push(params);
      return reply(params) as never;
    });
  }
  let close: () => Promise<void>;
  if (mode === "stateful") {
    const server = createSilgoriServer(store, options.server);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    close = async () => {
      await client.close();
      await server.close();
    };
  } else {
    const handler = createMcpHandler(() => createSilgoriServer(store, options.server), { responseMode: "auto" });
    const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    });
    await client.connect(transport);
    close = async () => {
      await client.close();
      await handler.close();
    };
  }
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call(name, args);
    const text = (r.content as { type: string; text: string }[])[0]!.text;
    return { isError: r.isError === true, raw: text, data: r.isError ? text : JSON.parse(text) };
  };
  return { client, call, tool, forms, close };
}

/** Un almacén de imágenes con todas las formas de subirlas, para ver las herramientas que añade. */
export const FAKE_MEDIA: MediaHost = {
  saveSvg: async () => ({ url: "https://media.silgori.test/m/a", mimeType: "image/svg+xml" }),
  createUploadLink: async () => ({
    uploadUrl: "https://api.silgori.test/v1/media/drop/t",
    mediaUrl: "https://media.silgori.test/m/c",
    expiresAt: "2026-12-09T12:00:00.000Z",
  }),
  fileUpload: {
    maxSizeBytes: 5 * 1024 * 1024,
    prepareUpload: async () => ({
      ok: true,
      target: { fileId: "f1", url: "https://api.silgori.test/v1/media/upload/t", credentials: "omit" },
      requestState: "state-1",
    }),
    completeUpload: async () => ({ ok: true, media: { url: "https://media.silgori.test/m/d", mimeType: "image/png" } }),
  },
};

export const MITOCONDRIA = {
  title: "La mitocondria produce ATP por respiración celular",
  rubric: ["Produce ATP", "Usa oxígeno en la respiración celular"],
  topics: ["célula"],
  cards: [{ prompt: "¿Qué produce la mitocondria y mediante qué proceso?", answer: "ATP, mediante la respiración celular" }],
};
export const CLOROPLASTO = {
  title: "El cloroplasto convierte la luz en glucosa",
  rubric: ["Convierte energía luminosa en química"],
  topics: ["fotosíntesis"],
  cards: [{ prompt: "¿Qué orgánulo convierte la luz en energía química?", answer: "El cloroplasto, en la fotosíntesis" }],
};
export const RIBOSOMA = {
  title: "El ribosoma traduce el ARN mensajero a proteína",
  rubric: ["Lee codones del ARNm", "Une aminoácidos"],
  topics: ["célula"],
  cards: [
    { prompt: "¿Qué estructura lee el ARN mensajero para fabricar proteínas?", answer: "El ribosoma" },
    { form: "explain", prompt: "¿Por qué una mutación en un codón puede cambiar la proteína?" },
  ],
};

/** Textos que el modelo nunca debe ver durante un repaso: respuestas, títulos y rúbricas. */
export const SECRETS = [
  ...[MITOCONDRIA, CLOROPLASTO].flatMap((i) => [i.title, ...i.rubric, ...i.cards.map((c) => c.answer)]),
  "ATP",
  "El cloroplasto",
];

/**
 * Cuaderno «Biología» en español con dos ideas aceptadas que tocan hoy y, si se pide, otras en la bandeja.
 * Devuelve el reloj para moverlo.
 */
export async function seededStore(opts: { inbox?: boolean } = {}) {
  const clock = { now: new Date("2026-12-07T09:00:00.000Z") };
  const store = memoryStore();
  await store.updateSettings({ timeZone: "Europe/Madrid" });
  const setup = await connectClient(store, { server: { now: () => clock.now } });
  const notebook = (await setup.tool("create_notebook", { title: "Biología", language: "es" })).data;
  const added = (await setup.tool("add_ideas", { notebookId: notebook.id, provider: "claude", ideas: [MITOCONDRIA, CLOROPLASTO] })).data;
  await setup.tool("accept_ideas", { ideaIds: added.ids });
  let inboxIds: string[] = [];
  if (opts.inbox) {
    const more = await setup.tool("add_ideas", {
      notebookId: notebook.id,
      provider: "claude",
      conversationTitle: "Orgánulos",
      ideas: [RIBOSOMA, { ...MITOCONDRIA, title: "La membrana interna de la mitocondria tiene crestas", cards: [{ prompt: "¿Para qué sirven las crestas mitocondriales?", answer: "Aumentan la superficie para la cadena respiratoria" }], rubric: ["Más superficie"] }, { ...CLOROPLASTO, title: "Los tilacoides captan la luz", cards: [{ prompt: "¿Dónde se capta la luz en el cloroplasto?", answer: "En los tilacoides" }], rubric: ["Tilacoides"] }],
      warningsReviewed: true,
    });
    inboxIds = more.data.ids;
  }
  await setup.close();
  clock.now = new Date("2026-12-08T09:00:00.000Z");
  return { store, clock, notebook, activeIds: added.ids as string[], inboxIds };
}
