#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createMcpFetchHandler, isLoopback, loopbackHosts } from "./http.js";
import { createMnemiaServer } from "./server.js";
import { jsonFileStore } from "./store.js";

const USAGE = `Usage: mnemia-mcp [--vocabulary] [--http] [--host 127.0.0.1] [--port 3333]

Without options it speaks MCP over stdio (Claude Desktop, Claude Code...).
With --http it serves MCP over Streamable HTTP at http://<host>:<port>/mcp.
With --vocabulary the assistant can turn vocabulary (acronyms and new words) on in a
notebook. Once a notebook has it on, the option is no longer needed.

Environment variables:
  MNEMIA_DATA_FILE        Data file (default: ~/.mnemia/store.json)
  MNEMIA_TOKEN            Bearer token required in HTTP mode (mandatory outside localhost)
  MNEMIA_ALLOWED_ORIGINS  Browser origins to accept, separated by commas`;

// stdout es el canal MCP en modo stdio: todo el diagnóstico va a stderr.
let args;
try {
  ({ values: args } = parseArgs({
    options: {
      http: { type: "boolean", default: false },
      vocabulary: { type: "boolean", default: false },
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
const options = args.vocabulary ? { offerVocabulary: true } : {};

if (!args.http) {
  serveStdio(() => createMnemiaServer(store, options));
  console.error(`Mnemia MCP ready over stdio (data in ${dataFile})`);
} else {
  const port = Number(args.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    console.error(`Invalid port: ${args.port}`);
    process.exit(2);
  }
  const token = process.env.MNEMIA_TOKEN || undefined;
  const local = isLoopback(args.host);
  // Escucha en la dirección literal: no depende de a qué resuelva "localhost".
  const hostname = args.host === "localhost" ? "127.0.0.1" : args.host;
  if (!local && !token) {
    console.error("To listen outside localhost, set MNEMIA_TOKEN.");
    process.exit(2);
  }
  const allowedOrigins = (process.env.MNEMIA_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const fetch = createMcpFetchHandler({
    ...options,
    store,
    ...(token ? { token } : {}),
    ...(local ? { allowedHosts: loopbackHosts(port, hostname) } : {}),
    allowedOrigins,
  });
  serve({ fetch, port, hostname }, (info) => {
    const shownHost = info.family === "IPv6" ? `[${info.address}]` : info.address;
    console.error(`Mnemia MCP at http://${shownHost}:${info.port}/mcp (data in ${dataFile})`);
  });
}
