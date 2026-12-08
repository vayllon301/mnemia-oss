import { describe, expect, it } from "vitest";
import type { Idea } from "@mnemia/format";
import { buildSession, calibration, createScheduler, newSchedulingState, pickCard } from "./index.js";

const now = new Date("2026-12-07T09:00:00.000Z");
const idea = (id: string, topic: string, forms: Idea["cards"][number]["form"][] = ["recall"]): Idea => ({
  id,
  notebookId: "n1",
  title: id,
  rubric: [id],
  topics: [topic],
  links: [],
  cards: forms.map((form, i) => ({ id: `${id}-${i}`, form, prompt: `${id} ${form}`, media: [] })),
  createdAt: now.toISOString(),
});

describe("planificador", () => {
  const scheduler = createScheduler({ fuzz: false });

  it("una idea nueva contestada 'good' avanza y se programa en el futuro", () => {
    const next = scheduler.review(newSchedulingState(now), "good", now);
    expect(next.reps).toBe(1);
    expect(new Date(next.due).getTime()).toBeGreaterThan(now.getTime());
  });

  it("'easy' programa más lejos que 'again'", () => {
    const p = scheduler.preview(newSchedulingState(now), now);
    expect(new Date(p.easy).getTime()).toBeGreaterThan(new Date(p.again).getTime());
  });

  it("intercala por tema", () => {
    const items = ["a1", "a2", "b1", "b2"].map((id) => ({ idea: idea(id, id[0]!), state: newSchedulingState(now) }));
    const order = buildSession(items, now).map((i) => i.idea.id);
    expect(order).toEqual(["a1", "b1", "a2", "b2"]);
  });

  it("la sesión trae lo vencido antes que lo nuevo y respeta los límites", () => {
    const seen = scheduler.review(newSchedulingState(now), "good", now);
    const later = new Date(new Date(seen.due).getTime() + 1000);
    const items = [
      { idea: idea("nueva1", "t"), state: newSchedulingState(now) },
      { idea: idea("nueva2", "t"), state: newSchedulingState(now) },
      { idea: idea("vencida", "t"), state: seen },
    ];
    expect(buildSession(items, later, { newLimit: 1 }).map((i) => i.idea.id)).toEqual(["vencida", "nueva1"]);
    expect(buildSession(items, now, { newLimit: 0 })).toEqual([]);
  });

  it("en ligero pregunta en forma recordar; en profundo rota por todas las tarjetas", () => {
    const i = idea("x", "t", ["recall", "explain", "apply"]);
    const at = (reps: number) => ({ ...newSchedulingState(now), reps });
    expect([0, 1, 2].map((r) => pickCard(i, at(r), "light").form)).toEqual(["recall", "recall", "recall"]);
    expect([0, 1, 2, 3].map((r) => pickCard(i, at(r), "deep").form)).toEqual(["recall", "explain", "apply", "recall"]);
    // Sin tarjeta de recordar, el ritmo ligero usa las que haya.
    expect(pickCard(idea("y", "t", ["explain"]), at(5), "light").form).toBe("explain");
  });

  it("calcula la calibración", () => {
    const r = calibration([
      { ideaId: "i", grade: "again", reviewedAt: now.toISOString(), confidence: 1 },
      { ideaId: "i", grade: "good", reviewedAt: now.toISOString(), confidence: 1 },
    ]);
    expect(r?.overconfidence).toBeCloseTo(0.5);
  });
});
