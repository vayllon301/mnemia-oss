import { describe, expect, it } from "vitest";
import type { Review } from "@silgori/format";
import { newSchedulingState } from "./fsrs.js";
import type { ScheduledIdea } from "./session.js";
import { learningProgress } from "./progress.js";

const now = new Date("2026-12-12T12:00:00Z");
const active: ScheduledIdea[] = ["a", "b"].map(id => ({
  idea: { id, notebookId: "n", title: id, rubric: [id], topics: [], links: [], cards: [], createdAt: now.toISOString() },
  state: { ...newSchedulingState(new Date("2026-12-13T06:00:00Z")), phase: "review" },
}));
const review = (id: string, time: string, patch: Partial<Review> = {}): Review => ({
  id, reviewedAt: time + ":00Z", ideaId: "a", form: "recall", grade: "again", ...patch,
});
const progress = (...reviews: Review[]) => learningProgress(active, reviews, now, "America/Chicago");
const yesterday = review("1", "2026-12-12T05:59");
const today = review("2", "2026-12-12T06:00");

describe("learningProgress", () => {
  it("uses local days, first attempts and distinct forms regardless of arrival order", () => {
    const retry = review("3", "2026-12-12T06:01", { grade: "hard" });
    const apply = review("4", "2026-12-12T06:01", { form: "apply", grade: "good" });
    expect(progress(retry, apply, yesterday, today, today)).toEqual({
      byForm: [{ form: "recall", attempts: 2, again: 2 }, { form: "apply", attempts: 1, again: 0 }],
      practiceIdeaId: "a",
      practiceForm: "recall",
    });
    expect(progress(today, yesterday)).toMatchObject({ practiceIdeaId: "a", practiceForm: "recall" });
    expect(progress(today, { ...today, form: "apply", id: "3" })).toMatchObject({ practiceIdeaId: null, practiceForm: null });
    // Distinct local days on DIFFERENT forms do NOT qualify: must be the SAME idea+form on 2 distinct days.
    expect(progress(yesterday, { ...today, form: "explain", id: "3" })).toMatchObject({ practiceIdeaId: null, practiceForm: null });
    // Failing a deep form on 2 distinct local days qualifies that deep form.
    expect(progress({ ...yesterday, form: "explain" }, { ...today, form: "explain" })).toMatchObject({
      practiceIdeaId: "a",
      practiceForm: "explain",
    });
  });
  it("excludes future, invalid, inactive and old observations, includes local day 30", () => {
    expect(learningProgress(active, [today], now, null)).toBeNull();
    expect(progress(review("1", "2026-11-13T06:00"), review("2", "2026-11-13T05:59"),
      review("3", "2026-12-12T12:01"), { ...today, ideaId: "gone" }, { ...today, reviewedAt: "bad" })).toEqual({
      byForm: [{ form: "recall", attempts: 1, again: 1 }], practiceIdeaId: null, practiceForm: null,
    });
  });
  it("keeps counts but skips due, short-step and inactive candidates in local time", () => {
    const candidate = (state: Partial<ScheduledIdea["state"]>, status: ScheduledIdea["status"] = "active") =>
      learningProgress([{ ...active[0]!, status, state: { ...active[0]!.state, ...state } }], [yesterday, today], now, "America/Chicago");
    const counts = [{ form: "recall", attempts: 2, again: 2 }];
    for (const due of ["2026-12-12T09:00:00Z", "2026-12-13T05:59:59Z"]) {
      expect(candidate({ due })).toEqual({ byForm: counts, practiceIdeaId: null, practiceForm: null });
    }
    expect(candidate({ phase: "relearning" })).toMatchObject({ practiceIdeaId: null, practiceForm: null });
    expect(candidate({ phase: "learning" })).toMatchObject({ practiceIdeaId: null, practiceForm: null });
    expect(candidate({}, "archived")).toEqual({ byForm: [], practiceIdeaId: null, practiceForm: null });
    expect(candidate({})).toMatchObject({ practiceIdeaId: "a", practiceForm: "recall" });
  });
  it("suppresses stale suggestions and breaks ties deterministically", () => {
    expect(progress(review("1", "2026-12-02T12:00"), review("2", "2026-12-05T12:00"))).toMatchObject({
      practiceIdeaId: null,
      practiceForm: null,
    });
    const rows = [yesterday, today, { ...yesterday, ideaId: "b", id: "3" }, { ...today, ideaId: "b", id: "4" }];
    expect(progress(...rows)).toMatchObject({ practiceIdeaId: "b", practiceForm: "recall" });
    expect(progress(...rows.reverse())).toEqual(progress(...rows.slice().reverse()));
    // Same idea failing two forms on 2 days each picks the most recent miss deterministically.
    const twoForms = [
      review("1", "2026-12-10T12:00", { form: "recall" }),
      review("2", "2026-12-11T12:00", { form: "recall" }),
      review("3", "2026-12-10T12:00", { form: "explain" }),
      review("4", "2026-12-12T07:00", { form: "explain" }),
    ];
    expect(progress(...twoForms)).toMatchObject({ practiceIdeaId: "a", practiceForm: "explain" });
    expect(progress(...twoForms.slice().reverse())).toEqual(progress(...twoForms));
  });
});

describe("delayed transfer practice", () => {
  const a = review("a1", "2026-12-09T12:00", { grade: "easy" });
  const b = { ...a, ideaId: "b", id: "b1" };
  const miss = review("a2", "2026-12-09T13:00", { form: "apply" });
  const suggest = (rows: Review[], lastAt?: string, ideas = active) =>
    learningProgress(ideas, rows, now, "America/Chicago", {
      practiced: new Map(lastAt ? [["a", { count: 1, lastAt }]] : []), delayDays: 3, stepDays: 2,
    })?.transferIdeaId;

  it("uses the last daily first recall and waits three local dates after every form and practice", () => {
    expect(suggest([a])).toBe("a");
    expect(suggest([a], "2026-12-10T05:59:59Z")).toBe("a");
    expect(suggest([a], "2026-12-10T06:00:00Z")).toBeUndefined();
    expect(suggest([a, review("x", "2026-12-10T06:00", { form: "tell" })])).toBeUndefined();
    expect(suggest([a, review("x", "2026-12-09T10:00")])).toBeUndefined();
    expect(suggest([miss])).toBeUndefined();
    expect(suggest([a], undefined, [{ ...active[0]!, status: "archived" }])).toBeUndefined();
    expect(suggest([a], undefined, [{ ...active[0]!, state: { ...active[0]!.state, due: "2026-12-13T05:59:59Z" } }])).toBeUndefined();
    expect(progress(a)).not.toHaveProperty("transferIdeaId");
  });

  it("skips an unsuitable identifier before ranking without changing progress", () => {
    const rows = [a, b, miss];
    const result = learningProgress(active, rows, now, "America/Chicago", {
      practiced: new Map(), delayDays: 3, stepDays: 2, acceptsId: id => id === "b",
    });
    expect(suggest(rows)).toBe("a");
    expect(result).toEqual({ ...progress(...rows), transferIdeaId: "b" });
  });

  it("prefers an unresolved application miss, then no attempt, and rotates ties on alternate days", () => {
    expect(suggest([b, a, miss])).toBe("a");
    expect(suggest([a, b, { ...miss, form: "explain", failureReason: "could_not_apply" }])).toBe("a");
    const hit = { ...miss, id: "a3", grade: "good" as const };
    expect(suggest([a, b, hit])).toBe("b");
    expect(suggest([a, b, hit, { ...miss, reviewedAt: "2026-12-08T10:00:00Z" }])).toBe("b");
    expect(suggest([a, b])).toBe(suggest([b, a]));
    const later = active.map(i => ({ ...i, state: { ...i.state, due: "2026-12-15T12:00:00Z" } }));
    const onDay = (day: number) => learningProgress(later, [a, b], new Date(`2026-12-${day}T12:00:00Z`), "America/Chicago",
      { practiced: new Map(), delayDays: 3, stepDays: 2 });
    expect(onDay(13)?.transferIdeaId).toBeUndefined();
    const next = onDay(14);
    expect(new Set([suggest([a, b]), next?.transferIdeaId])).toEqual(new Set(["a", "b"]));
  });
});
