import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { handleMcpRequest } from "./http.js";
import { createSilgoriServer, SERVER_INSTRUCTIONS, type SilgoriServerOptions } from "./server.js";
import { jsonFileStore, MAX_TERMS, memoryStore, type Store } from "./store.js";
import { VOCABULARY_TOOLS } from "./vocabulary.js";

async function setup(make: (now: () => Date) => Store = (now) => memoryStore(undefined, { now })) {
  let clock = new Date("2026-12-22T10:00:00.000Z");
  const now = () => clock;
  const store = make(now);
  const server = createSilgoriServer(store, { now });
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    return { isError: result.isError === true, text, data: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
  };
  const nb = (await call("create_notebook", { title: "Redes", language: "es" })).data as { id: string };
  return { store, client, call, notebookId: nb.id, setClock: (iso: string) => { clock = new Date(iso); } };
}

const dns = { term: "DNS", meaning: "Sistema que traduce nombres de dominio a direcciones IP." };
const tcp = { term: "TCP", meaning: "Protocolo que entrega los datos en orden y sin pérdidas." };

/** Lo que recibe una IA que se conecta ahora a `store`: sus instrucciones y los nombres de la lista. */
async function connectTo(store: Store, options: SilgoriServerOptions = {}) {
  const server = createSilgoriServer(store, options);
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  const instructions = client.getInstructions() ?? "";
  await client.close();
  return { instructions, tools, names: tools.map((t) => t.name) };
}
const vocabularyNames = (names: string[]) => names.filter((n) => VOCABULARY_TOOLS.has(n)).sort();

describe("vocabulario por MCP", () => {
  it("apagado no ocupa contexto: ni en la lista ni en las instrucciones; encendido, sí", async () => {
    const { store, notebookId } = await setup();
    const off = await connectTo(store);
    expect(off.instructions).toBe(SERVER_INSTRUCTIONS);
    expect(JSON.stringify(off)).not.toMatch(/vocabulary|_terms|term_review/i);

    await store.vocabulary!.setVocabulary(notebookId, true);
    const on = await connectTo(store);
    // Lo que se esconde es justo lo que registra el módulo del vocabulario.
    expect(on.names.filter((n) => !off.names.includes(n)).sort()).toEqual([...VOCABULARY_TOOLS].sort());
    expect(on.instructions).toContain("get_vocabulary_session");
    expect(on.instructions).toContain("add_terms");

    await store.vocabulary!.setVocabulary(notebookId, false);
    expect(await connectTo(store)).toEqual(off);
  });

  it("una conexión abierta y las peticiones HTTP ven el cambio sin volver a crear nada", async () => {
    const { store, client, notebookId } = await setup();
    const http = async (method: string, params: object, version: string) => {
      const modern = version >= "2026";
      const _meta = {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      };
      const res = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": version,
            ...(modern ? { "mcp-method": method } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: modern ? { ...params, _meta } : params }),
        }),
        store,
      );
      const raw = await res.text();
      const body = raw.startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
      return (JSON.parse(body) as { result: { instructions?: string; tools?: { name: string }[] } }).result;
    };
    const seen = async () => {
      const init = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } };
      const [open, legacy, modern, hello, discover] = await Promise.all([
        client.listTools(),
        http("tools/list", {}, "2025-11-25"),
        http("tools/list", {}, "2026-07-28"),
        http("initialize", init, "2025-11-25"),
        http("server/discover", {}, "2026-07-28"),
      ]);
      return {
        lists: [open, legacy, modern].map((r) => vocabularyNames(r.tools!.map((t) => t.name)).length),
        instructions: [hello, discover].map((r) => r.instructions!.includes("add_terms")),
      };
    };
    expect(await seen()).toEqual({ lists: [0, 0, 0], instructions: [false, false] });
    await store.vocabulary!.setVocabulary(notebookId, true);
    expect(await seen()).toEqual({ lists: [6, 6, 6], instructions: [true, true] });
  });

  it("el servidor propio puede ofrecerlo siempre, para activarlo desde el chat", async () => {
    const { instructions, names } = await connectTo(memoryStore(), { offerVocabulary: true });
    expect(vocabularyNames(names)).toHaveLength(6);
    expect(instructions).toContain("add_terms");
    const { vocabulary: _, ...plain } = memoryStore();
    expect((await connectTo(plain, { offerVocabulary: true })).instructions).toBe(SERVER_INSTRUCTIONS);
  });

  it("si no se puede leer lo que está encendido, la IA conecta igual", async () => {
    const store = memoryStore();
    const broken: Store = {
      ...store,
      getSettings: () => Promise.reject(new Error("roto")),
      vocabulary: { ...store.vocabulary!, listVocabularyNotebooks: () => Promise.reject(new Error("roto")) },
    };
    const { instructions, names } = await connectTo(broken);
    expect(instructions).toBe(SERVER_INSTRUCTIONS);
    expect(names).toContain("list_ideas");
  });

  it("está apagado hasta que la persona lo quiere, y lo propuesto espera a que se acepte", async () => {
    const { call, notebookId } = await setup();
    const refused = await call("add_terms", { notebookId, terms: [dns] });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toContain("enableVocabulary");
    expect((await call("list_terms")).data).toMatchObject({ terms: [], enabledNotebookIds: [] });
    expect((await call("list_notebooks")).data[0]).not.toHaveProperty("vocabulary");
    for (const args of [{}, { notebookId }]) expect((await call("get_vocabulary_session", args)).data).toMatchObject({ items: [], enabled: false });

    const added = (await call("add_terms", { notebookId, enableVocabulary: true, terms: [dns, { term: " dns ", meaning: "otra" }, tcp] })).data;
    expect(added.added.map((t: { term: string }) => t.term)).toEqual(["DNS", "TCP"]);
    expect(added.existing).toEqual(["dns"]);
    expect((await call("list_notebooks")).data[0]).toMatchObject({ vocabulary: true, ideas: 0, inbox: 0 });
    const empty = (await call("get_vocabulary_session", { practice: true })).data;
    expect(empty.items).toEqual([]);
    expect(empty).not.toHaveProperty("enabled");

    const [first, second] = added.added.map((t: { id: string }) => t.id);
    expect((await call("record_term_review", { termId: first, prompt: "term", grade: "good" })).isError).toBe(true);
    expect((await call("accept_terms", { termIds: [first] })).data.accepted).toEqual([first]);
    // Descartar no borra lo ya aceptado.
    expect((await call("discard_terms", { termIds: [first, second] })).data.discarded).toEqual([second]);
    expect((await call("list_terms")).data).toMatchObject({ total: 1, terms: [{ term: "DNS", status: "active", lookupOnly: false }] });
  });

  it("se repasa desde el día siguiente, alterna el sentido, cuenta para la racha y no mezcla ideas", async () => {
    const { call, notebookId, setClock } = await setup();
    await call("update_settings", { timeZone: "Europe/Madrid" });
    const { added } = (await call("add_terms", { notebookId, enableVocabulary: true, terms: [dns] })).data;
    const termId = added[0].id;
    await call("accept_terms", { termIds: [termId] });
    expect((await call("get_vocabulary_session")).data).toMatchObject({ due: 0, new: 0, items: [], nextDue: expect.any(String) });

    setClock("2026-12-23T10:00:00.000Z");
    const session = (await call("get_vocabulary_session")).data;
    expect(session).toMatchObject({ new: 1, items: [{ termId, prompt: "term", question: "DNS", answer: dns.meaning, isNew: true }] });
    const review = { termId, prompt: "term", grade: "good", reviewId: "r1" };
    const recorded = (await call("record_term_review", review)).data;
    expect(recorded).toMatchObject({ recorded: true, duplicate: false });
    // Reintentar el mismo repaso no lo cuenta dos veces; reusar su id para otro, tampoco.
    expect((await call("record_term_review", review)).data).toMatchObject({ duplicate: true, nextDue: recorded.nextDue });
    expect((await call("record_term_review", { ...review, grade: "again" })).isError).toBe(true);
    expect((await call("get_stats")).data).toMatchObject({ streak: { days: 1 } });

    setClock(new Date(Date.parse(recorded.nextDue) + 1000).toISOString());
    const next = (await call("get_vocabulary_session")).data.items[0];
    expect(next).toMatchObject({ prompt: "meaning", question: dns.meaning, answer: "DNS" });
  });

  it("asentado y sin tocar aún, un repaso no se guarda; practicar no mueve el calendario", async () => {
    const { call, notebookId, setClock } = await setup();
    const { added } = (await call("add_terms", { notebookId, enableVocabulary: true, terms: [dns] })).data;
    const termId = added[0].id;
    await call("accept_terms", { termIds: [termId] });
    setClock("2026-12-24T10:00:00.000Z");
    const first = (await call("record_term_review", { termId, prompt: "term", grade: "easy" })).data;
    expect(first.phase).toBe("review");
    expect((await call("get_vocabulary_session")).data.items).toEqual([]);
    expect((await call("get_vocabulary_session", { practice: true })).data.items).toHaveLength(1);
    const early = await call("record_term_review", { termId, prompt: "meaning", grade: "again" });
    expect(early.isError).toBe(true);
    expect((await call("list_terms")).data.terms[0].due).toBe(first.nextDue);
  });

  it("solo consulta: está en la lista y nunca en la sesión", async () => {
    const { call, notebookId, setClock } = await setup();
    const { added } = (await call("add_terms", { notebookId, enableVocabulary: true, terms: [{ ...dns, lookupOnly: true }] })).data;
    await call("accept_terms", { termIds: [added[0].id] });
    setClock("2026-12-30T10:00:00.000Z");
    expect((await call("list_terms", { query: "dominio" })).data.terms[0]).toMatchObject({ lookupOnly: true });
    expect((await call("get_vocabulary_session", { practice: true })).data.items).toEqual([]);
    expect((await call("record_term_review", { termId: added[0].id, prompt: "term", grade: "good" })).isError).toBe(true);
  });

  it("rechaza cuadernos e ideas que no existen y no pasa del tope", async () => {
    const { call, store, notebookId } = await setup();
    expect((await call("add_terms", { notebookId: "nope", enableVocabulary: true, terms: [dns] })).isError).toBe(true);
    expect((await call("add_terms", { notebookId, enableVocabulary: true, terms: [{ ...dns, ideaId: "nope" }] })).isError).toBe(true);
    const createdAt = "2026-12-22T10:00:00.000Z";
    const many = Array.from({ length: MAX_TERMS }, (_, i) => ({
      term: { id: `t${i}`, notebookId, term: `T${i}`, meaning: "m", review: true, createdAt },
      status: "active" as const,
    }));
    await store.vocabulary!.addTerms(notebookId, many);
    const full = await call("add_terms", { notebookId, enableVocabulary: true, terms: [dns] });
    expect(full).toMatchObject({ isError: true });
    expect(await store.vocabulary!.listTerms()).toHaveLength(MAX_TERMS);
  });

  it("se guarda en el archivo y borrar el cuaderno borra sus términos", async () => {
    const dir = mkdtempSync(join(tmpdir(), "silgori-vocab-"));
    try {
      const file = join(dir, "store.json");
      const { call, notebookId } = await setup((now) => jsonFileStore(file, { now }));
      // Quien no lo usa no ve cambiar su archivo.
      expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("vocabulary");
      await call("add_terms", { notebookId, enableVocabulary: true, terms: [dns] });
      const reopened = jsonFileStore(file);
      expect(await reopened.vocabulary!.listTerms(notebookId)).toHaveLength(1);
      await reopened.deleteNotebook(notebookId);
      expect(await reopened.vocabulary!.listTerms()).toEqual([]);
      expect(await reopened.vocabulary!.listVocabularyNotebooks()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("un almacén sin vocabulario no tiene sus herramientas", async () => {
    const { vocabulary: _, ...plain } = memoryStore();
    const { names } = await connectTo(plain);
    expect(names).toContain("list_ideas");
    expect(vocabularyNames(names)).toEqual([]);
  });
});
