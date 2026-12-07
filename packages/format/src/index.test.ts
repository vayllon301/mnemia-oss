import { describe, expect, it } from "vitest";
import { Card, createDeckFile, parseDeckFile } from "./index.js";

const now = "2026-12-07T09:00:00.000Z";

describe("formato de mazos", () => {
  it("rellena valores por defecto en una tarjeta", () => {
    const card = Card.parse({ id: "c1", deckId: "d1", kind: "basic", prompt: "¿2+2?", answer: "4", createdAt: now });
    expect(card.concepts).toEqual([]);
    expect(card.media).toEqual([]);
  });

  it("ida y vuelta de un archivo de mazo", () => {
    const file = createDeckFile(
      { id: "d1", title: "Mates", language: "es", tags: [], createdAt: now },
      [{ id: "c1", deckId: "d1", kind: "basic", prompt: "¿2+2?", answer: "4", media: [], concepts: ["suma"], tags: [], createdAt: now }],
    );
    expect(parseDeckFile(JSON.parse(JSON.stringify(file)))).toEqual(file);
  });

  it("rechaza tarjetas sin respuesta", () => {
    expect(() => Card.parse({ id: "c1", deckId: "d1", kind: "basic", prompt: "?", answer: "", createdAt: now })).toThrow();
  });
});
