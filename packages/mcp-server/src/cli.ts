#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMnemiaServer } from "./server.js";
import { jsonFileStore } from "./store.js";

const dataFile = process.env.MNEMIA_DATA_FILE ?? join(homedir(), ".mnemia", "store.json");
const server = createMnemiaServer(jsonFileStore(dataFile));
await server.connect(new StdioServerTransport());
// stdout es el canal MCP: los mensajes de diagnóstico van a stderr.
console.error(`Mnemia MCP listo (datos en ${dataFile})`);
