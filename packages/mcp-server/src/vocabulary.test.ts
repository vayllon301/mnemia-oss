import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createMnemiaServer } from "./server.js";
import { jsonFileStore, MAX_TERMS, memoryStore, type Store } from "./store.js";

async function setup(make: (now: () => Date) => Store = (now) => memoryStore(undefined, { now })) {
  let clock = new Date("2026-12-22T10:00:00.000Z");
  const now = () => clock;
  const store = make(now);
  const server = createMnemiaServer(store, { now });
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

describe("vocabulario por MCP", () => {
  it("está apagado hasta que la persona lo quiere, y lo propuesto espera a que se acepte", async () => {
    const { call, notebookId } = await setup();
    const refused = await call("add_terms", { notebookId, terms: [dns] });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toContain("enableVocabulary");
    expect((await call("list_terms")).data).toMatchObject({ terms: [], enabledNotebookIds: [] });
    expect((await call("list_notebooks")).data[0]).not.toHaveProperty("vocabulary");

    const added = (await call("add_terms", { notebookId, enableVocabulary: true, terms: [dns, { term: " dns ", meaning: "otra" }, tcp] })).data;
    expect(added.added.map((t: { term: string }) => t.term)).toEqual(["DNS", "TCP"]);
    expect(added.existing).toEqual(["dns"]);
    expect((await call("list_notebooks")).data[0]).toMatchObject({ vocabulary: true, ideas: 0, inbox: 0 });
    expect((await call("get_vocabulary_session", { practice: true })).data.items).toEqual([]);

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
    const dir = mkdtempSync(join(tmpdir(), "mnemia-vocab-"));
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

  it("un almacén sin vocabulario no ofrece sus herramientas", async () => {
    const { vocabulary: _, ...plain } = memoryStore();
    const server = createMnemiaServer(plain);
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("list_ideas");
    expect(names.filter((n) => /term|vocabulary/.test(n))).toEqual([]);
  });
});
