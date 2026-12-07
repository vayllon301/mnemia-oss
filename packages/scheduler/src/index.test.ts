import { describe, expect, it } from "vitest";
import type { Card } from "@mnemia/format";
import { buildSession, calibration, createScheduler, newSchedulingState } from "./index.js";

const now = new Date("2026-12-07T09:00:00.000Z");
const card = (id: string, concept: string): Card => ({
  id, deckId: "d1", kind: "basic", prompt: id, answer: id, media: [], concepts: [concept], tags: [],
  createdAt: now.toISOString(),
});

describe("planificador", () => {
  const scheduler = createScheduler({ fuzz: false });

  it("una tarjeta nueva contestada 'good' avanza y se programa en el futuro", () => {
    const next = scheduler.review(newSchedulingState(now), "good", now);
    expect(next.reps).toBe(1);
    expect(new Date(next.due).getTime()).toBeGreaterThan(now.getTime());
  });

  it("'easy' programa más lejos que 'again'", () => {
    const p = scheduler.preview(newSchedulingState(now), now);
    expect(new Date(p.easy).getTime()).toBeGreaterThan(new Date(p.again).getTime());
  });

  it("intercala por concepto", () => {
    const items = ["a1", "a2", "b1", "b2"].map((id) => ({ card: card(id, id[0]!), state: newSchedulingState(now) }));
    const order = buildSession(items, now).map((i) => i.card.id);
    expect(order).toEqual(["a1", "b1", "a2", "b2"]);
  });

  it("calcula la calibración", () => {
    const r = calibration([
      { cardId: "c", grade: "again", reviewedAt: now.toISOString(), confidence: 1 },
      { cardId: "c", grade: "good", reviewedAt: now.toISOString(), confidence: 1 },
    ]);
    expect(r?.overconfidence).toBeCloseTo(0.5);
  });
});
