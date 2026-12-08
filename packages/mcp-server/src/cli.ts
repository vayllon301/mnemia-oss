#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpFetchHandler, isLoopback, loopbackHosts } from "./http.js";
import { createMnemiaServer } from "./server.js";
import { jsonFileStore } from "./store.js";

const USAGE = `Uso: mnemia-mcp [--http] [--host 127.0.0.1] [--port 3333]

Sin opciones habla MCP por stdio (Claude Desktop, Claude Code...).
Con --http sirve MCP por Streamable HTTP en http://<host>:<port>/mcp.

Variables de entorno:
  MNEMIA_DATA_FILE        Archivo de datos (por defecto ~/.mnemia/store.json)
  MNEMIA_TOKEN            Token Bearer exigido en modo HTTP (obligatorio fuera de localhost)
  MNEMIA_ALLOWED_ORIGINS  Orígenes de navegador permitidos, separados por comas`;

// stdout es el canal MCP en modo stdio: todo el diagnóstico va a stderr.
let args;
try {
  ({ values: args } = parseArgs({
    options: {
      http: { type: "boolean", default: false },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "3333" },
      help: { type: "boolean", short: "h", default: false },
    },
  }));
} catch (err) {
  console.error(`${(err as Error).message}\n\n${USAGE}`);
  process.exit(2);
}
if (args.help) {
  console.error(USAGE);
  process.exit(0);
}

const dataFile = process.env.MNEMIA_DATA_FILE ?? join(homedir(), ".mnemia", "store.json");
const store = jsonFileStore(dataFile);

if (!args.http) {
  await createMnemiaServer(store).connect(new StdioServerTransport());
  console.error(`Mnemia MCP listo por stdio (datos en ${dataFile})`);
} else {
  const port = Number(args.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    console.error(`Puerto no válido: ${args.port}`);
    process.exit(2);
  }
  const token = process.env.MNEMIA_TOKEN || undefined;
  const local = isLoopback(args.host);
  // Escucha en la dirección literal: no depende de a qué resuelva "localhost".
  const hostname = args.host === "localhost" ? "127.0.0.1" : args.host;
  if (!local && !token) {
    console.error("Para escuchar fuera de localhost define MNEMIA_TOKEN.");
    process.exit(2);
  }
  const allowedOrigins = (process.env.MNEMIA_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const fetch = createMcpFetchHandler({
    store,
    ...(token ? { token } : {}),
    ...(local ? { allowedHosts: loopbackHosts(port) } : {}),
    allowedOrigins,
  });
  serve({ fetch, port, hostname }, (info) => {
    const shownHost = info.family === "IPv6" ? `[${info.address}]` : info.address;
    console.error(`Mnemia MCP en http://${shownHost}:${info.port}/mcp (datos en ${dataFile})`);
  });
}
