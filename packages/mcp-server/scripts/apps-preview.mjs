#!/usr/bin/env node
// Manual preview of the MCP Apps (the interactive views) on a local host page.
//
//   pnpm --filter @silgori/mcp-server apps:preview            # then open the printed URL
//   pnpm --filter @silgori/mcp-server apps:preview -- --port 4800
//
// It builds nothing itself: the package script builds first. The page plays the part of a chat client: it calls the
// linked tool, loads the view in a sandboxed iframe with the CSP the resource declares, answers the view's
// `ui/initialize`, passes its `tools/call` to an in-memory Silgori server and shows what the model would receive.
// The data is a Spanish demo notebook, seeded again on every start and with the "Reset data" button.
// Logs go to stderr; nothing is written to disk.

import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { APP_URIS, createSilgoriServer, MCP_APP_MIME, memoryStore, SERVER_VERSION, UI_EXTENSION_ID } from "../dist/index.js";

const HOST = "127.0.0.1";
const DAY = 86_400_000;
const MEDIA_ORIGIN = "https://upload.wikimedia.org";

function portArgument() {
  const i = process.argv.indexOf("--port");
  const raw = i >= 0 ? process.argv[i + 1] : process.env.PORT;
  const port = Number(raw ?? 4718);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error(`Invalid port: ${raw}`);
  return port;
}

// ---- Demo data -------------------------------------------------------------------------------------------------

const MICROGRAPH = {
  kind: "image",
  url: `${MEDIA_ORIGIN}/wikipedia/commons/0/0c/Mitochondria%2C_mammalian_lung_-_TEM.jpg`,
  alt: "Micrografía electrónica de tejido pulmonar de mamífero",
  attribution: "Louisa Howard / Wikimedia Commons",
  license: "Public domain",
};

const SETTLED = [
  {
    title: "La mitocondria obtiene ATP oxidando nutrientes con oxígeno",
    rubric: ["Produce ATP", "Necesita oxígeno (respiración aerobia)"],
    topics: ["célula", "energía"],
    cards: [
      { prompt: "¿Qué obtiene la célula en la mitocondria y qué necesita para conseguirlo?", answer: "ATP, oxidando nutrientes con oxígeno en la respiración celular" },
      { form: "apply", prompt: "Un veneno bloquea la cadena respiratoria. ¿Por qué la célula se queda sin energía aunque tenga glucosa?", answer: "Sin cadena respiratoria la mitocondria apenas produce ATP a partir de la glucosa" },
    ],
  },
  {
    title: "El cloroplasto convierte la energía de la luz en energía química",
    rubric: ["Capta la luz con clorofila", "Guarda la energía en glucosa"],
    topics: ["fotosíntesis"],
    cards: [{ prompt: "¿Qué transformación de energía ocurre en el cloroplasto?", answer: "La energía de la luz pasa a energía química, guardada en glucosa" }],
  },
  {
    title: "El ribosoma traduce el ARN mensajero a proteína",
    rubric: ["Lee codones del ARNm", "Une aminoácidos en el orden que marcan"],
    topics: ["célula", "genética"],
    cards: [
      { prompt: "¿Qué hace el ribosoma con el ARN mensajero?", answer: "Lee sus codones y une los aminoácidos en ese orden para formar una proteína" },
      { form: "explain", prompt: "¿Por qué cambiar una sola base del ADN puede cambiar la proteína que se fabrica?" },
    ],
  },
  {
    title: "La bicapa lipídica frena el paso de las moléculas polares",
    rubric: ["Interior hidrófobo", "Las moléculas polares necesitan proteínas de transporte"],
    topics: ["membrana"],
    cards: [{ prompt: "¿Por qué la glucosa no atraviesa sola la membrana plasmática?", answer: "Es polar y el interior de la bicapa es hidrófobo: necesita una proteína transportadora" }],
  },
  {
    title: "En la ósmosis el agua va hacia donde hay más solutos",
    rubric: ["El agua se mueve, no los solutos", "Hacia la mayor concentración de solutos"],
    topics: ["membrana"],
    cards: [
      { prompt: "En la ósmosis, ¿hacia dónde se mueve el agua?", answer: "Hacia el lado con más solutos, a través de una membrana semipermeable" },
      { form: "apply", prompt: "Si pones un glóbulo rojo en agua destilada, ¿qué le pasa?", answer: "Entra agua por ósmosis: se hincha y puede estallar" },
    ],
  },
];

const RECENT = [
  {
    title: "Las crestas de la mitocondria amplían la superficie que produce ATP",
    rubric: ["Pliegues de la membrana interna", "Más superficie para la cadena respiratoria"],
    topics: ["célula", "energía"],
    cards: [
      {
        prompt: "En esta micrografía se ven orgánulos con pliegues internos. ¿Para qué le sirven esos pliegues a la célula?",
        answer: "Son las crestas mitocondriales: amplían la membrana interna, donde se produce el ATP",
        media: [MICROGRAPH],
      },
    ],
  },
  {
    title: "El transporte activo gasta energía para ir contra gradiente",
    rubric: ["Gasta ATP", "Va de menos a más concentración"],
    topics: ["membrana"],
    cards: [{ form: "connect", prompt: "¿En qué se diferencia el transporte activo de la difusión?", answer: "El activo gasta ATP y va contra gradiente; la difusión no gasta energía y va a favor" }],
  },
  {
    title: "Los lisosomas digieren con enzimas que solo trabajan a pH ácido",
    rubric: ["Enzimas digestivas", "El pH ácido protege al resto de la célula"],
    topics: ["célula"],
    cards: [{ prompt: "¿Por qué una fuga de un lisosoma daña poco al citoplasma?", answer: "Sus enzimas solo trabajan a pH ácido y el citoplasma es casi neutro" }],
  },
];

const INBOX = [
  {
    title: "Los tilacoides captan la luz en el cloroplasto",
    rubric: ["La clorofila está en los tilacoides"],
    topics: ["fotosíntesis"],
    cards: [{ prompt: "¿En qué parte del cloroplasto se capta la luz?", answer: "En las membranas de los tilacoides, donde está la clorofila" }],
  },
  {
    title: "El ciclo de Calvin fija CO₂ con la energía de la fase luminosa",
    rubric: ["Ocurre en el estroma", "Usa ATP y NADPH de la fase luminosa"],
    topics: ["fotosíntesis"],
    cards: [{ prompt: "¿De dónde saca el ciclo de Calvin la energía para fijar CO₂?", answer: "Del ATP y el NADPH que produce la fase luminosa" }],
  },
  {
    title: "Fotosíntesis y respiración celular son procesos complementarios",
    rubric: ["Los productos de una son los reactivos de la otra"],
    topics: ["fotosíntesis", "energía"],
    cards: [{ form: "connect", prompt: "¿Qué relación hay entre lo que produce la fotosíntesis y lo que usa la respiración celular?", answer: "Una produce glucosa y O₂; la otra los consume y devuelve CO₂ y agua" }],
  },
];

const PROPOSAL = [
  {
    title: "El aparato de Golgi modifica y reparte las proteínas",
    rubric: ["Recibe del retículo", "Empaqueta en vesículas con destino"],
    topics: ["célula"],
    cards: [{ prompt: "¿Qué hace el aparato de Golgi con las proteínas que le llegan del retículo?", answer: "Las modifica, las empaqueta en vesículas y las envía a su destino" }],
  },
  {
    title: "El núcleo separa la transcripción de la traducción",
    rubric: ["El ARNm sale del núcleo", "Permite procesar el ARN antes de traducirlo"],
    topics: ["genética"],
    cards: [
      { prompt: "¿Qué dos procesos separa el núcleo en una célula eucariota?", answer: "La transcripción (dentro) y la traducción (fuera, en los ribosomas)" },
      { form: "explain", prompt: "¿Qué ventaja tiene para una célula eucariota que el ADN esté dentro del núcleo?", answer: "Deja procesar el ARN antes de que salga a traducirse" },
    ],
  },
];

async function connect(store, serverOptions) {
  const handler = createMcpHandler(() => createSilgoriServer(store, serverOptions), { responseMode: "auto" });
  const client = new Client(
    { name: "silgori-apps-preview", version: SERVER_VERSION },
    { capabilities: { extensions: { [UI_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME] } } }, versionNegotiation: { mode: "auto" } },
  );
  const transport = new StreamableHTTPClientTransport(new URL("http://preview.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
      await handler.close();
    },
  };
}

async function tool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.find((c) => c.type === "text")?.text ?? "";
  if (result.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
}

/** A notebook with a few weeks of reviews (some missed), two new ideas and three waiting in the inbox. */
async function seed() {
  const store = memoryStore();
  await store.updateSettings({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  let fixed = null;
  const serverOptions = { now: () => fixed ?? new Date(), apps: { mediaOrigins: [MEDIA_ORIGIN] } };
  const at = (daysAgo, hour) => {
    const d = new Date(Date.now() - daysAgo * DAY);
    d.setHours(hour, 0, 0, 0);
    return d;
  };
  const { client, close } = await connect(store, serverOptions);
  try {
    // Ideas from a conversation are first due the next day.
    fixed = at(22, 20);
    const notebook = await tool(client, "create_notebook", {
      title: "Biología celular",
      language: "es",
      description: "Orgánulos, membrana y energía de la célula",
    });
    const add = async (ideas, conversationTitle) => {
      const added = await tool(client, "add_ideas", { notebookId: notebook.id, provider: "claude", conversationTitle, ideas, warningsReviewed: true });
      if (!added.ids) throw new Error(`add_ideas saved nothing: ${JSON.stringify(added.warnings ?? added)}`);
      return added.ids;
    };
    const settled = await add(SETTLED, "La célula por dentro");
    await tool(client, "accept_ideas", { ideaIds: settled });
    const { ideas } = await tool(client, "get_ideas", { ideaIds: settled });
    const cardsOf = new Map(ideas.map((idea) => [idea.id, idea.cards.map((c) => c.id)]));
    // The first card while learning; the last one (another form, where there is one) in the last week.
    const cardFor = (id, daysAgo) => {
      const cards = cardsOf.get(id);
      return daysAgo <= 6 ? cards.at(-1) : cards[0];
    };
    // Grades per day (days ago) for each settled idea: a = again, h = hard, g = good, e = easy.
    const history = [
      [21, "gghgg"],
      [20, "ag.g."],
      [17, "g.ggh"],
      [12, ".gh.g"],
      [6, "ge.ga"],
      [3, "g.g.."],
      [2, ".a.g."],
      [1, "g.a.g"],
    ];
    const grades = { a: "again", h: "hard", g: "good", e: "easy" };
    for (const [daysAgo, row] of history) {
      for (let i = 0; i < row.length; i++) {
        if (row[i] === ".") continue;
        fixed = at(daysAgo, 9 + i);
        await tool(client, "record_review", { ideaId: settled[i], cardId: cardFor(settled[i], daysAgo), grade: grades[row[i]], pace: "light" });
      }
    }
    fixed = at(1, 20);
    await tool(client, "accept_ideas", { ideaIds: await add(RECENT, "Transporte y digestión celular") });
    fixed = null;
    await add(INBOX, "Fotosíntesis y respiración");
    return { store, serverOptions: { ...serverOptions, now: () => new Date() }, notebookId: notebook.id };
  } finally {
    await close();
  }
}

// ---- Host -------------------------------------------------------------------------------------------------------

function presets(notebookId) {
  return [
    { id: "review-light", label: "Review · light", uri: APP_URIS.review, tool: "start_review", arguments: { pace: "light" } },
    { id: "review-deep", label: "Review · deep", uri: APP_URIS.review, tool: "start_review", arguments: { pace: "deep" } },
    { id: "inbox", label: "Inbox", uri: APP_URIS.inbox, tool: "list_inbox", arguments: {} },
    {
      // Saving the same proposal twice is refused as a duplicate, so this one starts from fresh data.
      id: "proposal",
      label: "Proposal",
      fresh: true,
      uri: APP_URIS.inbox,
      tool: "add_ideas",
      arguments: { notebookId, provider: "claude", conversationTitle: "Orgánulos que reparten y guardan", ideas: PROPOSAL },
    },
    { id: "progress", label: "Progress", uri: APP_URIS.progress, tool: "get_stats", arguments: {} },
  ];
}

/** The CSP a host builds from `_meta.ui.csp`; with no domains declared, nothing outside the page loads. */
function cspFor(meta) {
  const csp = meta?.ui?.csp ?? {};
  const resources = (csp.resourceDomains ?? []).join(" ");
  const connect = (csp.connectDomains ?? []).join(" ") || "'none'";
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src data: ${resources}`.trim(),
    `media-src data: ${resources}`.trim(),
    `font-src data: ${resources}`.trim(),
    `connect-src ${connect}`,
  ].join("; ");
}

function withCsp(html, meta) {
  const tag = `<meta http-equiv="Content-Security-Policy" content="${cspFor(meta)}">`;
  return html.replace(/<head>/i, `<head>${tag}`);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("Body too large");
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

async function main() {
  const hostPage = await readFile(new URL("./apps-preview.html", import.meta.url), "utf8");
  let demo = await seed();
  let session = await connect(demo.store, demo.serverOptions);
  const reset = async () => {
    await session.close();
    demo = await seed();
    session = await connect(demo.store, demo.serverOptions);
  };

  const routes = {
    "GET /": async () => ({ type: "text/html; charset=utf-8", body: hostPage }),
    "GET /api/presets": async () => presets(demo.notebookId).map(({ id, label }) => ({ id, label })),
    "POST /api/open": async (body) => {
      const find = () => presets(demo.notebookId).find((p) => p.id === body.preset);
      let preset = find();
      if (!preset) throw new Error(`Unknown preset: ${body.preset}`);
      if (preset.fresh) {
        await reset();
        preset = find();
      }
      const { contents } = await session.client.readResource({ uri: preset.uri });
      const page = contents[0];
      const result = await session.client.callTool({ name: preset.tool, arguments: preset.arguments });
      return { tool: preset.tool, arguments: preset.arguments, uri: preset.uri, csp: cspFor(page._meta), html: withCsp(page.text, page._meta), result };
    },
    "POST /api/call": async (body) => session.client.callTool({ name: String(body.name), arguments: body.arguments ?? {} }),
    "POST /api/reset": async () => {
      await reset();
      return { ok: true };
    },
  };

  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://preview.local").pathname;
    const route = routes[`${req.method} ${path}`];
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    try {
      const out = await route(req.method === "POST" ? await readBody(req) : {});
      if (out && typeof out.body === "string") {
        res.writeHead(200, { "content-type": out.type, "cache-control": "no-store" }).end(out.body);
      } else {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(out));
      }
    } catch (err) {
      console.error(err);
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: String(err?.message ?? err) }));
    }
  });

  let port = portArgument();
  for (let attempt = 0; ; attempt++) {
    const listening = await new Promise((resolve, reject) => {
      server.once("error", (err) => (err.code === "EADDRINUSE" && attempt < 10 ? resolve(false) : reject(err)));
      server.listen(port, HOST, () => resolve(true));
    });
    if (listening) break;
    port++;
  }
  console.error(`Silgori MCP Apps preview: http://${HOST}:${port}/  (Ctrl+C to stop)`);

  const stop = async () => {
    server.close();
    await session.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
