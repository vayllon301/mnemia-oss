import { createHash, timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMnemiaServer, type MnemiaServerOptions } from "./server.js";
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

/**
 * Atiende una petición MCP (Streamable HTTP) sin sesiones: cada POST crea un
 * servidor y un transporte nuevos sobre `store`. Así funciona igual en un
 * proceso, en varios o en una plataforma sin estado.
 *
 * No autentica: quien lo llame decide de quién es `store`.
 */
export async function handleMcpRequest(
  request: Request,
  store: Store,
  options: MnemiaServerOptions = {},
): Promise<Response> {
  // Sin sesiones no hay flujo de avisos que abrir con GET ni sesión que cerrar con DELETE.
  if (request.method !== "POST") return jsonRpcError(405, "Método no permitido", { allow: "POST" });
  const text = await readText(request, MAX_MCP_BODY_BYTES);
  if (text === undefined) return jsonRpcError(413, "El cuerpo de la petición supera el tamaño máximo");
  if (exceedsJsonValues(text, MAX_MCP_BODY_VALUES)) return jsonRpcError(400, "La petición tiene demasiados elementos");
  const checked = new Request(request.url, { method: "POST", headers: request.headers, body: text });
  const server = createMnemiaServer(store, options);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(checked);
  } finally {
    await server.close();
  }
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
    if (url.pathname !== path) return jsonRpcError(404, "No encontrado");
    if (allowedHosts && !allowedHosts.includes((request.headers.get("host") ?? "").toLowerCase())) {
      return jsonRpcError(403, "Host no permitido");
    }
    const origin = request.headers.get("origin");
    if (origin && !allowedOrigins.includes(origin)) return jsonRpcError(403, "Origen no permitido");
    if (token !== undefined) {
      const header = request.headers.get("authorization") ?? "";
      const given = header.startsWith("Bearer ") ? header.slice(7) : "";
      if (!given || !safeEqual(given, token)) {
        return jsonRpcError(401, "Falta el token o no es válido", { "www-authenticate": 'Bearer realm="mnemia"' });
      }
    }
    return handleMcpRequest(request, store, serverOptions);
  };
}

/** Hosts válidos para un servidor que escucha en loopback en `port`. */
export function loopbackHosts(port: number): string[] {
  return ["localhost", "127.0.0.1", "[::1]"].flatMap((h) => [h, `${h}:${port}`]);
}

/**
 * Solo direcciones literales: un nombre como `127.example.com` puede resolver
 * a cualquier sitio. `localhost` se acepta porque la CLI lo cambia por
 * `127.0.0.1` antes de escuchar.
 */
export function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "::1" || (isIPv4(hostname) && hostname.startsWith("127."));
}
