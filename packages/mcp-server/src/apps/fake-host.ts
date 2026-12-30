import { Window } from "happy-dom";
import type { Client } from "@modelcontextprotocol/client";
import { MCP_APPS_PROTOCOL_VERSION } from "./runtime.js";

/**
 * Solo para pruebas: un anfitrión MCP Apps de mentira. Carga la página de una app en happy-dom, contesta su
 * `ui/initialize`, le manda la entrada y el resultado de la herramienta, y pasa sus `tools/call` a un cliente MCP
 * real. Apunta lo que la página manda al modelo (`ui/update-model-context`, `ui/message`) y su tamaño.
 */

type Json = Record<string, unknown>;
export interface ToolResultLike {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: unknown;
}

export interface OpenAppOptions {
  client: Client;
  uri: string;
  /** Herramienta que abre la app: el anfitrión la llama y pasa el resultado a la página. */
  tool?: { name: string; arguments?: Json };
  /** O un resultado ya hecho. */
  result?: ToolResultLike;
  hostContext?: Json;
}

export async function openApp(options: OpenAppOptions) {
  const { client } = options;
  const { contents } = await client.readResource({ uri: options.uri });
  const html = (contents[0] as { text: string }).text;
  const args = options.tool?.arguments ?? {};
  const toolResult =
    options.result ?? ((await client.callTool({ name: options.tool!.name, arguments: args })) as ToolResultLike);

  const log = {
    modelContext: [] as { content?: { type: string; text: string }[]; structuredContent?: Json }[],
    messages: [] as Json[],
    sizes: [] as { width: number; height: number }[],
    toolCalls: [] as { name: string; arguments?: Json }[],
    initialize: undefined as Json | undefined,
    errors: [] as unknown[],
  };

  const win = new Window({
    url: "https://sandbox.mnemia.test/",
    settings: {
      enableJavaScriptEvaluation: true,
      disableJavaScriptFileLoading: true,
      disableErrorCapturing: true,
      // Solo corre el código de nuestras páginas.
      suppressInsecureJavaScriptEnvironmentWarning: true,
    },
  });
  // happy-dom no maqueta: un tamaño fijo, más el relleno del propio elemento, para que la página tenga algo que medir.
  (win.HTMLElement.prototype as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = function (this: {
    style: { paddingTop: string; paddingBottom: string };
  }) {
    const height = 321 + (parseInt(this.style.paddingTop, 10) || 0) + (parseInt(this.style.paddingBottom, 10) || 0);
    return { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: height, width: 400, height };
  };

  const parent = {
    postMessage(message: unknown) {
      setTimeout(() => {
        handle(message as Json).catch((err) => log.errors.push(err));
      }, 0);
    },
  };
  Object.defineProperty(win, "parent", { value: parent, configurable: true });
  const send = (data: Json) =>
    win.dispatchEvent(new win.MessageEvent("message", { data: { jsonrpc: "2.0", ...data }, source: parent as never }));

  async function handle(msg: Json) {
    const id = msg.id;
    switch (msg.method) {
      case "ui/initialize":
        log.initialize = msg.params as Json;
        send({
          id,
          result: {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            hostInfo: { name: "fake-host", version: "0.0.0" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "dark", locale: "es-ES", displayMode: "inline", ...options.hostContext },
          },
        });
        return;
      case "ui/notifications/initialized":
        send({ method: "ui/notifications/tool-input", params: { arguments: args } });
        send({ method: "ui/notifications/tool-result", params: toolResult });
        return;
      case "tools/call": {
        const params = msg.params as { name: string; arguments?: Json };
        log.toolCalls.push(params);
        try {
          send({ id, result: await client.callTool(params) });
        } catch (err) {
          send({ id, error: { code: -32603, message: String(err) } });
        }
        return;
      }
      case "ui/update-model-context":
        log.modelContext.push(msg.params as never);
        send({ id, result: {} });
        return;
      case "ui/message":
        log.messages.push(msg.params as Json);
        send({ id, result: {} });
        return;
      case "ui/notifications/size-changed":
        log.sizes.push(msg.params as never);
        return;
      default:
        if (id !== undefined) send({ id, error: { code: -32601, message: "Method not found" } });
    }
  }

  win.document.write(html);
  const doc = win.document;

  const text = () => doc.getElementById("app")?.textContent ?? "";
  async function waitFor<T>(probe: () => T | null | undefined | false, what = "condition", ms = 3000): Promise<T> {
    const started = Date.now();
    for (;;) {
      const value = probe();
      if (value) return value;
      if (log.errors.length) throw log.errors[0];
      if (Date.now() - started > ms) throw new Error(`Timed out waiting for ${what}. Page: ${text()}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  const buttons = () => [...doc.querySelectorAll("button")] as unknown as { textContent: string | null; disabled: boolean; click(): void }[];
  const button = (label: string) => buttons().find((b) => b.textContent === label && !b.disabled);
  async function click(label: string) {
    const b = await waitFor(() => button(label), `button «${label}»`);
    b.click();
  }
  /** Todo lo que el modelo podría leer de esta app: el resultado de la herramienta y lo que la página le manda. */
  const modelText = () =>
    [
      ...((toolResult.content as { type: string; text?: string }[] | undefined) ?? []).map((c) => c.text ?? ""),
      ...log.modelContext.flatMap((m) => [...(m.content ?? []).map((c) => c.text), JSON.stringify(m.structuredContent ?? {})]),
      ...log.messages.map((m) => JSON.stringify(m)),
    ].join("\n");

  return {
    win,
    doc,
    log,
    toolResult,
    text,
    waitFor,
    button,
    click,
    modelText,
    keydown: (key: string) => doc.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true })),
    close: () => win.happyDOM.close(),
  };
}
