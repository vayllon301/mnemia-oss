import { describe, expect, it } from "vitest";
import { Idea, createCollectionFile, parseCollectionFile, type IdeaContent } from "./index.js";

const now = "2026-12-07T09:00:00.000Z";
const idea = (id: string, extra: Partial<IdeaContent> = {}): IdeaContent => ({
  id,
  title: `Idea ${id}`,
  rubric: ["punto clave"],
  topics: [],
  links: [],
  cards: [{ id: `${id}-c1`, form: "recall", prompt: "¿?", answer: "respuesta", media: [] }],
  createdAt: now,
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

  it("rechaza colecciones con ids repetidos o enlaces rotos", () => {
    const file = { format: "mnemia.collection", version: 2, collection };
    expect(() => parseCollectionFile({ ...file, ideas: [idea("a"), idea("a")] })).toThrow();
    expect(() =>
      parseCollectionFile({ ...file, ideas: [idea("a", { links: [{ type: "related", ideaId: "x" }] })] }),
    ).toThrow();
  });
});
