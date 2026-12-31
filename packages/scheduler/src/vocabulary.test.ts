import type { Grade, TermPrompt } from "@silgori/format";
import { describe, expect, it } from "vitest";
import { createScheduler, newSchedulingState, type SchedulingState } from "./fsrs.js";
import { nextTermPrompt, planVocabulary, termReviewCounts, vocabularyCounts, VOCABULARY_NEW_LIMIT, type ScheduledTerm } from "./vocabulary.js";

const now = new Date("2026-12-22T10:00:00.000Z");
const days = (n: number) => new Date(now.getTime() + n * 86_400_000);
const settled = (due: Date, lastReview = days(-10)): SchedulingState => ({
  ...newSchedulingState(days(-20)),
  phase: "review",
  stability: 10,
  difficulty: 5,
  due: due.toISOString(),
  lastReview: lastReview.toISOString(),
});
const entry = (id: string, notebookId: string, state: SchedulingState, review = true): ScheduledTerm => ({
  term: { id, notebookId, term: id, meaning: "m", review, createdAt: days(-20).toISOString() },
  state,
});

describe("repaso de vocabulario", () => {
  it("alterna el sentido y repite el mismo tras «Otra vez»", () => {
    const next = (prompt: TermPrompt, grade: Grade) => nextTermPrompt({ prompt, grade });
    expect(nextTermPrompt(undefined)).toBe("term");
    expect(next("term", "good")).toBe("meaning");
    expect(next("meaning", "hard")).toBe("term");
    expect(next("meaning", "again")).toBe("meaning");
  });

  it("cuenta lo que toca y lo nuevo, sin los de solo consulta ni lo que aún no toca", () => {
    const entries = [
      entry("a", "n1", settled(days(-1))),
      entry("b", "n1", settled(days(1))),
      entry("c", "n1", newSchedulingState(days(-1))),
      entry("d", "n1", newSchedulingState(days(1))),
      entry("e", "n1", settled(days(-1)), false),
    ];
    expect(vocabularyCounts(entries, now)).toEqual({ due: 1, new: 1 });
  });

  it("intercala cuadernos y limita los nuevos", () => {
    const entries = [
      entry("a1", "n1", settled(days(-5))),
      entry("a2", "n1", settled(days(-4))),
      entry("b1", "n2", settled(days(-3))),
      ...Array.from({ length: 30 }, (_, i) => entry(`x${i}`, "n3", newSchedulingState(days(-1)))),
    ];
    const plan = planVocabulary(entries, now).map((p) => p.entry.term.id);
    expect(plan.filter((id) => id.startsWith("x"))).toHaveLength(VOCABULARY_NEW_LIMIT);
    expect(plan.indexOf("b1")).toBeLessThan(plan.indexOf("a2"));
  });

  it("la práctica incluye lo que no toca, y un repaso de algo asentado antes de tiempo no cuenta", () => {
    const early = entry("a", "n1", settled(days(3)));
    expect(planVocabulary([early], now)).toEqual([]);
    expect(planVocabulary([early], now, { practice: true })).toHaveLength(1);
    expect(termReviewCounts(early.state, now.toISOString())).toBe(false);
    expect(termReviewCounts(settled(days(-1)), now.toISOString())).toBe(true);
    // En los pasos de aprendizaje sí: es la repetición dentro de la misma sesión.
    const failed = createScheduler().review(settled(days(-1)), "again", now);
    expect(Date.parse(failed.due)).toBeGreaterThan(now.getTime());
    expect(termReviewCounts(failed, now.toISOString())).toBe(true);
  });

  it("practicar varias veces acaba pasando por todos, y uno sin repasar se pregunta por el término", () => {
    let seed = 1;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    const seen = { ...entry("visto", "n1", settled(days(3))), last: { prompt: "term" as const, grade: "good" as const } };
    const entries = [seen, ...Array.from({ length: 44 }, (_, i) => entry(`t${i}`, "n1", settled(days(3))))];
    const asked = new Map<string, Set<TermPrompt>>();
    for (let i = 0; i < 20; i += 1) {
      const plan = planVocabulary(entries, now, { practice: true, random });
      expect(plan).toHaveLength(20);
      for (const { entry: e, prompt } of plan) asked.set(e.term.id, (asked.get(e.term.id) ?? new Set()).add(prompt));
    }
    expect(asked.size).toBe(45);
    expect(asked.get("visto")).toEqual(new Set(["term", "meaning"]));
    expect(asked.get("t0")).toEqual(new Set(["term"]));
  });
});
