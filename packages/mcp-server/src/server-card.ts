import { createHash } from "node:crypto";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import { SERVER_INFO, SERVER_VERSION } from "./server.js";

/**
 * MCP Server Card (SEP-2127, extensión `ext-server-card`, aún experimental): un documento público que describe
 * cómo conectar con un servidor remoto, para que un cliente o un directorio lo descubra sin conectarse. Se sirve
 * en `<url del endpoint MCP>/server-card`, la ruta que reserva la especificación. No lleva herramientas ni
 * capacidades (las da `server/discover` al conectar) ni cómo instalarlo, y la autorización por OAuth se descubre
 * al conectar (RFC 9728), así que no necesita cabecera.
 *
 * El AI Catalog (`/.well-known/ai-catalog.json`, versión 0.9, candidata a la 1.0) apunta a la tarjeta desde la raíz
 * del dominio: es lo que lee un cliente que solo conoce el dominio.
 */
export const SERVER_CARD_SCHEMA = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
export const SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";
export const AI_CATALOG_MEDIA_TYPE = "application/ai-catalog+json";
/** Nombre para el registro de MCP con la identidad de GitHub que mantiene los paquetes. */
export const SERVER_CARD_NAME = "io.github.vayllon301/silgori";
/** Versión 2026-07-28 (sin estado) y las anteriores que el SDK sigue atendiendo. */
export const SERVER_PROTOCOL_VERSIONS: readonly string[] = ["2026-07-28", ...SUPPORTED_PROTOCOL_VERSIONS];

export interface ServerCardRemote {
  /** URL del endpoint MCP, por ejemplo `https://api.silgori.test/mcp`. */
  url: string;
  /** Si el endpoint pide `Authorization: Bearer <token>` fijo (el servidor autoalojado con `--token`). */
  bearerToken?: boolean;
}

const ICON_SIZES: Record<string, string[]> = {
  "https://silgori.com/icon-512.png": ["512x512"],
  "https://silgori.com/icon-192.png": ["192x192"],
  "https://silgori.com/favicon.svg": ["any"],
};

export function serverCard(remotes: readonly ServerCardRemote[]): Record<string, unknown> {
  return {
    $schema: SERVER_CARD_SCHEMA,
    name: SERVER_CARD_NAME,
    title: SERVER_INFO.title,
    version: SERVER_VERSION,
    description: SERVER_INFO.description,
    websiteUrl: SERVER_INFO.websiteUrl,
    repository: { url: "https://github.com/vayllon301/silgori-oss", source: "github", subfolder: "packages/mcp-server" },
    icons: SERVER_INFO.icons.map((icon) => ({ ...icon, ...(ICON_SIZES[icon.src] ? { sizes: ICON_SIZES[icon.src] } : {}) })),
    remotes: remotes.map((remote) => ({
      type: "streamable-http",
      url: remote.url,
      supportedProtocolVersions: [...SERVER_PROTOCOL_VERSIONS],
      ...(remote.bearerToken
        ? {
            headers: [
              {
                name: "Authorization",
                description: "Token set when the server was started.",
                isRequired: true,
                isSecret: true,
                value: "Bearer {token}",
                variables: { token: { description: "The server token.", isRequired: true, isSecret: true } },
              },
            ],
          }
        : {}),
    })),
  };
}

/** AI Catalog con una entrada: la tarjeta de este servidor. */
export function aiCatalog(cardUrl: string): Record<string, unknown> {
  return {
    specVersion: "0.9",
    host: { displayName: SERVER_INFO.title },
    entries: [
      {
        identifier: "urn:air:vayllon301.github.io:silgori:mcp",
        displayName: SERVER_INFO.title,
        description: SERVER_INFO.description,
        type: SERVER_CARD_MEDIA_TYPE,
        url: cardUrl,
      },
    ],
  };
}

/**
 * Respuesta HTTP de un documento de descubrimiento: público (CORS abierto, solo lectura), con `ETag` y una hora de
 * caché, como pide la especificación. Atiende `GET`, `HEAD` y la comprobación previa `OPTIONS`.
 */
export function discoveryResponse(request: Request, document: unknown, mediaType: string): Response {
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "access-control-allow-headers": "Content-Type, If-None-Match",
    "access-control-expose-headers": "ETag",
  };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "access-control-max-age": "86400" } });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { ...cors, allow: "GET, HEAD, OPTIONS" } });
  }
  const body = JSON.stringify(document);
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
  const headers = { ...cors, etag, "cache-control": "public, max-age=3600" };
  const seen = request.headers.get("if-none-match");
  if (
    seen &&
    seen.split(",").some((raw) => {
      const tag = raw.trim();
      return tag === "*" || tag.replace(/^W\//, "") === etag;
    })
  ) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: { ...headers, "content-type": `${mediaType}; charset=utf-8` },
  });
}
