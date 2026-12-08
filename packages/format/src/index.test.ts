import { describe, expect, it } from "vitest";
import { Card, Idea, alignReview, createCollectionFile, parseCollectionFile, type IdeaContent } from "./index.js";

const now = "2026-12-07T09:00:00.000Z";
const idea = (id: string, extra: Partial<IdeaContent> = {}): IdeaContent => ({
  id,
  title: `Idea ${id}`,
  rubric: ["punto clave"],
  topics: [],
  links: [],
  cards: [{ id: `${id}-c1`, form: "recall", prompt: "¿?", answer: "respuesta", media: [] }],
  ...extra,
});
const collection = { id: "col", title: "Mates", language: "es", version: 1, createdAt: now };

describe("formato", () => {
  it("rellena valores por defecto en una idea", () => {
    const parsed = Idea.parse({
      id: "i1",
      notebookId: "n1",
      title: "2 + 2 son 4",
      rubric: ["4"],
      cards: [{ id: "c1", form: "recall", prompt: "¿2+2?" }],
      createdAt: now,
    });
    expect(parsed.topics).toEqual([]);
    expect(parsed.links).toEqual([]);
    expect(parsed.cards[0]?.media).toEqual([]);
  });

  it("los temas se guardan en forma canónica", () => {
    const parsed = Idea.parse({
      id: "i1",
      notebookId: "n1",
      title: "t",
      rubric: ["x"],
      topics: ["  Célula ", "FOTOSÍNTESIS"],
      cards: [{ id: "c1", form: "recall", prompt: "¿?" }],
      createdAt: now,
    });
    expect(parsed.topics).toEqual(["célula", "fotosíntesis"]);
  });

  it("rechaza tarjetas con el id repetido, enlaces repetidos o a la propia idea, y medios que no sean https", () => {
    const base = { id: "i1", notebookId: "n1", title: "t", rubric: ["x"], createdAt: now };
    const card = { id: "c1", form: "recall", prompt: "¿?" };
    expect(() => Idea.parse({ ...base, cards: [card, card] })).toThrow(/tarjeta repetido/);
    const link = { type: "related", ideaId: "i2" };
    expect(() => Idea.parse({ ...base, cards: [card], links: [link, link] })).toThrow(/Enlace repetido/);
    expect(() => Idea.parse({ ...base, cards: [card], links: [{ type: "related", ideaId: "i1" }] })).toThrow(/consigo misma/);
    const media = (url: string) => Card.safeParse({ ...card, media: [{ kind: "image", url }] }).success;
    expect(media("https://ejemplo.org/foto.png")).toBe(true);
    expect(["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "http://ejemplo.org/a.png"].some(media)).toBe(false);
  });

  it("una idea necesita rúbrica y al menos una tarjeta", () => {
    const base = { id: "i1", notebookId: "n1", title: "t", createdAt: now };
    const card = { id: "c1", form: "recall", prompt: "¿?" };
    expect(() => Idea.parse({ ...base, rubric: [], cards: [card] })).toThrow();
    expect(() => Idea.parse({ ...base, rubric: ["x"], cards: [] })).toThrow();
  });

  it("ida y vuelta de un archivo de colección", () => {
    const file = createCollectionFile(collection, [
      idea("a", { links: [{ type: "contrast", ideaId: "b" }], topics: ["suma"] }),
      idea("b"),
    ]);
    expect(parseCollectionFile(JSON.parse(JSON.stringify(file)))).toEqual(file);
  });

  it("al crear la colección quita los enlaces a ideas de fuera", () => {
    const file = createCollectionFile(collection, [
      idea("a", { links: [{ type: "prerequisite", ideaId: "fuera" }, { type: "related", ideaId: "b" }] }),
      idea("b"),
    ]);
    expect(file.ideas[0]?.links).toEqual([{ type: "related", ideaId: "b" }]);
  });

  it("la colección no lleva el cuaderno, las fechas ni el origen de las ideas", () => {
    const private_ = Idea.parse({
      ...idea("a"),
      notebookId: "n1",
      source: { provider: "claude", conversationId: "conv", excerpt: "frase privada" },
      createdAt: "2026-11-01T08:00:00.000Z",
      updatedAt: "2026-11-02T08:00:00.000Z",
    });
    const file = createCollectionFile(collection, [private_]);
    expect(JSON.stringify(file.ideas)).not.toMatch(/notebookId|source|privada|conv|2026-11/);
    // Un archivo ajeno que los traiga se lee igual, sin conservarlos.
    const parsed = parseCollectionFile({ ...file, ideas: [private_] });
    expect(parsed).toEqual(file);
  });

  it("un repaso lleva la forma de su tarjeta, o la que se indique si no hay tarjeta", () => {
    const i = idea("a", { cards: [{ id: "c1", form: "explain", prompt: "¿?", media: [] }] });
    expect(alignReview(i, { cardId: "c1", form: "tell" as const })).toEqual({ ok: true, review: { cardId: "c1", form: "explain" } });
    expect(alignReview(i, { form: "apply" as const })).toEqual({ ok: true, review: { form: "apply" } });
    expect(alignReview(i, { cardId: "de-otra" }).ok).toBe(false);
    expect(alignReview(i, {}).ok).toBe(false);
  });

  it("rechaza colecciones con ids repetidos o enlaces rotos", () => {
    const file = { format: "mnemia.collection", version: 2, collection };
    expect(() => parseCollectionFile({ ...file, ideas: [idea("a"), idea("a")] })).toThrow();
    expect(() =>
      parseCollectionFile({ ...file, ideas: [idea("a", { links: [{ type: "related", ideaId: "x" }] })] }),
    ).toThrow();
  });
});
