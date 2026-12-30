import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { createMnemiaServer, type MnemiaServerOptions } from "./server.js";
import { discoveryResponse, SERVER_CARD_MEDIA_TYPE, serverCard } from "./server-card.js";
import type { Store } from "./store.js";

const jsonRpcError = (status: number, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** Tope del cuerpo de una petición MCP: el mismo que aplica el SDK. */
export const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;
/**
 * Tope de valores JSON en una petición MCP entera, cuente una llamada o un lote de ellas. Cada
 * elemento que no encaja con el esquema de una herramienta genera varios fallos de validación de
 * cientos de bytes, y un lote los suma todos: sin tope, unos cientos de KB bastan para agotar la
 * memoria. La llamada legítima más grande (una cola de repaso con miles de ids) queda por debajo.
 */
export const MAX_MCP_BODY_VALUES = 20_000;

/**
 * Indica si un texto JSON tiene más de `limit` valores, sin decodificarlo: cuenta las comas y las
 * aperturas de lista y de objeto que quedan fuera de los textos, que son (más uno, por el valor
 * raíz) una cota superior del número de valores. Sirve para rechazar un cuerpo antes de que decodificarlo ocupe decenas de
 * veces su tamaño (10 MiB de `{}` son más de 200 MB una vez decodificados).
 */
export function exceedsJsonValues(text: string, limit: number): boolean {
  let count = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (ch === 92) i++;
      else if (ch === 34) inString = false;
    } else if (ch === 34) inString = true;
    else if ((ch === 44 || ch === 91 || ch === 123) && ++count > limit) return true;
  }
  return false;
}

/** Lee el cuerpo como texto; `undefined` si pasa de `maxBytes` (deja de leer al pasarse). */
async function readText(request: Request, maxBytes: number): Promise<string | undefined> {
  if (Number(request.headers.get("content-length")) > maxBytes) return undefined;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

// `responseMode: "json"` matches stateless JSON-RPC replies; suppress only the SDK's info warning about mid-call notifications.
const quietLogger = {
  debug: () => {},
  info: () => {},
  warn: (msg: string, ...args: unknown[]) => {
    if (msg.includes("responseMode: 'json'")) return;
    console.error(msg, ...args);
  },
  error: (msg: string, ...args: unknown[]) => console.error(msg, ...args),
};

const mcpRequestCtx = new AsyncLocalStorage<{ store: Store; options: MnemiaServerOptions }>();

// Serves both MCP 2026-07-28 (stateless) and legacy 2025-11-25 / 2025-06-18 clients
// with one long-lived handler; AsyncLocalStorage binds each request's store and options.
const newHandler = () =>
  createMcpHandler(
    () => {
      const ctx = mcpRequestCtx.getStore();
      if (!ctx) throw new Error("Missing MCP request context");
      return createMnemiaServer(ctx.store, ctx.options);
    },
    {
      responseMode: "json",
      maxRequestBodySize: MAX_MCP_BODY_BYTES,
      logger: quietLogger,
    },
  );

const sharedHandler = newHandler();

export interface McpRequestOptions extends MnemiaServerOptions {
  /**
   * Token ya verificado por quien llama. Con él, `toolScopeChallenge` puede contestar `403 insufficient_scope`
   * antes de que la petición llegue al servidor.
   */
  authInfo?: AuthInfo;
}

/**
 * Atiende una petición MCP (Streamable HTTP) sin sesiones: cada POST crea un
 * servidor nuevo sobre `store` a través de un manejador HTTP compartido. Así
 * funciona igual en un proceso, en varios o en una plataforma sin estado.
 *
 * No autentica: quien lo llame decide de quién es `store`.
 */
export async function handleMcpRequest(
  request: Request,
  store: Store,
  requestOptions: McpRequestOptions = {},
): Promise<Response> {
  const { authInfo, ...options } = requestOptions;
  const auth = authInfo ? { authInfo } : {};
  // Sin sesiones no hay flujo de avisos que abrir con GET ni sesión que cerrar con DELETE.
  if (request.method !== "POST") return jsonRpcError(405, "Method not allowed", { allow: "POST" });
  const text = await readText(request, MAX_MCP_BODY_BYTES);
  if (text === undefined) return jsonRpcError(413, "The request body exceeds the maximum size");
  if (exceedsJsonValues(text, MAX_MCP_BODY_VALUES)) return jsonRpcError(400, "The request has too many elements");
  let parsedBody: unknown;
  let hasParsedBody = false;
  if (text.length > 0) {
    try {
      parsedBody = JSON.parse(text);
      hasParsedBody = true;
    } catch {
      // Defer malformed JSON handling to the SDK so error codes and formatting stay identical.
    }
  }
  // Las peticiones 2025 sin sesión solo dicen su versión en esta cabecera (2026-07-28 la lleva en el mensaje).
  // Sin cabecera, la especificación Streamable HTTP manda suponer 2025-03-26.
  const protocolVersion = request.headers.get("mcp-protocol-version")?.trim() || "2025-03-26";
  const serverOptions = { ...options, protocolVersion };
  return mcpRequestCtx.run({ store, options: serverOptions }, async () => {
    if (!hasParsedBody) {
      const checked = new Request(request.url, { method: "POST", headers: request.headers, body: text });
      return sharedHandler.fetch(checked, auth);
    }
    // Nunca se envían avisos: un flujo de `subscriptions/listen` se cierra al abrirlo, con un manejador
    // propio, para que no ocupe conexiones del compartido.
    if ((parsedBody as { method?: unknown } | null)?.method !== "subscriptions/listen") {
      return sharedHandler.fetch(request, { parsedBody, ...auth });
    }
    const handler = newHandler();
    try {
      return await handler.fetch(request, { parsedBody, ...auth });
    } finally {
      await handler.close();
    }
  });
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Compara dos secretos sin filtrar por el tiempo de respuesta cuánto coinciden. */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

export interface McpHttpOptions extends MnemiaServerOptions {
  store: Store;
  /** Ruta del endpoint MCP. Por defecto, `/mcp`. */
  path?: string;
  /** Si se indica, las peticiones deben llevar `Authorization: Bearer <token>`. */
  token?: string;
  /**
   * Valores de `Host` aceptados. Protege contra DNS rebinding cuando el
   * servidor escucha en localhost. Si no se indica, no se comprueba.
   */
  allowedHosts?: string[];
  /**
   * Orígenes de navegador aceptados. Las peticiones con una cabecera
   * `Origin` que no esté en la lista se rechazan; los clientes MCP que no son
   * navegadores no la envían.
   */
  allowedOrigins?: string[];
}

/** Manejador `fetch` para servir Mnemia por HTTP en el servidor autoalojado. */
export function createMcpFetchHandler(options: McpHttpOptions): (request: Request) => Promise<Response> {
  const path = options.path ?? "/mcp";
  const { store, token, allowedHosts, allowedOrigins = [], ...serverOptions } = options;
  return async (request) => {
    const url = new URL(request.url);
    const isCard = url.pathname === `${path}/server-card`;
    if (url.pathname !== path && !isCard) return jsonRpcError(404, "Not found");
    if (allowedHosts && !allowedHosts.includes((request.headers.get("host") ?? "").toLowerCase())) {
      return jsonRpcError(403, "Host not allowed");
    }
    // La tarjeta del servidor es pública y sin datos de nadie: cualquier origen la puede leer, sin token.
    if (isCard) {
      const card = serverCard([{ url: `${url.origin}${path}`, ...(token !== undefined ? { bearerToken: true } : {}) }]);
      return discoveryResponse(request, card, SERVER_CARD_MEDIA_TYPE);
    }
    const origin = request.headers.get("origin");
    if (origin && !allowedOrigins.includes(origin)) return jsonRpcError(403, "Origin not allowed");
    if (token !== undefined) {
      const header = request.headers.get("authorization") ?? "";
      const given = header.startsWith("Bearer ") ? header.slice(7) : "";
      if (!given || !safeEqual(given, token)) {
        return jsonRpcError(401, "The token is missing or not valid", { "www-authenticate": 'Bearer realm="mnemia"' });
      }
    }
    return handleMcpRequest(request, store, serverOptions);
  };
}

/** Hosts válidos para un servidor que escucha en loopback en `port`; `hostname`, si no es la dirección habitual. */
export function loopbackHosts(port: number, hostname = "127.0.0.1"): string[] {
  return ["localhost", "127.0.0.1", "[::1]", hostname].flatMap((h) => [h, `${h}:${port}`]);
}

/**
 * Solo direcciones literales: un nombre como `127.example.com` puede resolver
 * a cualquier sitio. `localhost` se acepta porque la CLI lo cambia por
 * `127.0.0.1` antes de escuchar.
 */
export function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "::1" || (isIPv4(hostname) && hostname.startsWith("127."));
}
