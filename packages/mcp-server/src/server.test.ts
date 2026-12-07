import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMnemiaServer } from "./server.js";
import { memoryStore } from "./store.js";

async function connect() {
  const server = createMnemiaServer(memoryStore(), { now: () => new Date("2026-12-07T09:00:00.000Z") });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const parse = (r: Awaited<ReturnType<Client["callTool"]>>) =>
  JSON.parse((r.content as { type: string; text: string }[])[0]!.text);

describe("servidor MCP", () => {
  it("expone las herramientas", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["add_cards", "create_deck", "get_review_session", "get_stats", "grade_card", "list_decks"],
    );
  });

  it("crea, repasa y califica", async () => {
    const client = await connect();
    const deck = parse(await client.callTool({ name: "create_deck", arguments: { title: "Biología" } }));
    await client.callTool({
      name: "add_cards",
      arguments: {
        deckId: deck.id,
        provider: "claude",
        cards: [
          { prompt: "¿Qué produce la mitocondria?", answer: "ATP", concepts: ["célula"] },
          { kind: "explain", prompt: "¿Por qué las hojas son verdes?", answer: "La clorofila refleja el verde", concepts: ["fotosíntesis"] },
        ],
      },
    });
    const session = parse(await client.callTool({ name: "get_review_session", arguments: {} }));
    expect(session).toHaveLength(2);
    const graded = parse(
      await client.callTool({ name: "grade_card", arguments: { cardId: session[0].id, grade: "good", confidence: 0.8 } }),
    );
    expect(graded.phase).not.toBe("new");
    const stats = parse(await client.callTool({ name: "get_stats", arguments: {} }));
    expect(stats).toMatchObject({ decks: 1, cards: 2, reviews: 1 });
  });

  it("falla con un mazo inexistente", async () => {
    const client = await connect();
    const r = await client.callTool({ name: "add_cards", arguments: { deckId: "x", cards: [{ prompt: "a", answer: "b" }] } });
    expect(r.isError).toBe(true);
  });
});
