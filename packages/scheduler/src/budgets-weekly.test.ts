import { describe, expect, it } from "vitest";
import type { Card, Form, Idea, Review } from "@mnemia/format";
import { createScheduler, newSchedulingState } from "./fsrs.js";
import { analyzeRetention, retention } from "./retention.js";
import {
  estimateSecondsPerIdea,
  estimateSessionMinutes,
  planPractice,
  planSession,
  sessionBudgetLimit,
  type DurationReviewSample,
  type ScheduledIdea,
} from "./session.js";
import { weeklySummary } from "./weekly.js";

const now = new Date("2026-12-20T12:00:00.000Z");

const makeIdea = (id: string, cards: Card[], extra: Partial<Idea> = {}): Idea => ({
  id,
  notebookId: "nb1",
  title: `Idea ${id}`,
  rubric: [`Rubric ${id}`],
  topics: [`topic-${id}`],
  links: [],
  cards,
  createdAt: "2026-11-01T08:00:00.000Z",
  ...extra,
});

const dueItem = (id: string, phase: "new" | "review" | "learning" = "review", dueOffsetHours = -2): ScheduledIdea => ({
  idea: makeIdea(id, [
    { id: `${id}-r`, form: "recall", prompt: `Recall ${id}`, answer: "A", media: [] },
    { id: `${id}-e`, form: "explain", prompt: `Explain ${id}`, media: [] },
  ]),
  state: {
    ...newSchedulingState(new Date(now.getTime() + dueOffsetHours * 3_600_000)),
    phase,
    reps: phase === "new" ? 0 : 2,
    stability: phase === "new" ? 0 : 5,
    lastReview: phase === "new" ? undefined : "2026-12-10T08:00:00.000Z",
  },
  status: "active",
});

describe("timed session budgets & allDue", () => {
  it("uses per-pace priors (20s light, 60s deep), ignores outliers, shrinks median and bounds retry overhead", () => {
    expect(estimateSecondsPerIdea("light", [], now)).toBe(20);
    expect(estimateSecondsPerIdea("deep", [], now)).toBe(60);
    expect(sessionBudgetLimit(2, "light", [], now)).toBe(6);
    expect(sessionBudgetLimit(5, "light", [], now)).toBe(15);
    expect(sessionBudgetLimit(10, "light", [], now)).toBe(30);
    expect(sessionBudgetLimit(20, "light", [], now)).toBe(60);
    expect(sessionBudgetLimit(5, "deep", [], now)).toBe(5);

    // Invalid durations (<1s or >300s) and other-pace reviews are ignored.
    const noisy: DurationReviewSample[] = [
      { pace: "light", grade: "good", durationMs: 500, reviewedAt: "2026-12-20T10:00:00.000Z" },
      { pace: "light", grade: "good", durationMs: 600_000, reviewedAt: "2026-12-20T10:01:00.000Z" },
      { pace: "deep", grade: "good", durationMs: 250_000, reviewedAt: "2026-12-20T10:02:00.000Z" },
    ];
    expect(estimateSecondsPerIdea("light", noisy, now)).toBe(20);

    // 10 valid 40s samples shrink halfway from 20s prior -> 30s.
    const fortySec: DurationReviewSample[] = Array.from({ length: 10 }, (_, i) => ({
      pace: "light",
      grade: "good",
      durationMs: 40_000,
      reviewedAt: new Date(now.getTime() - (i + 1) * 60_000).toISOString(),
    }));
    expect(estimateSecondsPerIdea("light", fortySec, now)).toBeCloseTo(30, 5);
    expect(sessionBudgetLimit(5, "light", fortySec, now)).toBe(10);

    // Only recent 200 samples are considered when more are passed.
    const manyReviews: DurationReviewSample[] = [
      ...Array.from({ length: 50 }, (_, i) => ({
        pace: "light" as const,
        grade: "good" as const,
        durationMs: 200_000,
        reviewedAt: new Date(now.getTime() - (300 + i) * 60_000).toISOString(),
      })),
      ...Array.from({ length: 200 }, (_, i) => ({
        pace: "light" as const,
        grade: "good" as const,
        durationMs: 10_000,
        reviewedAt: new Date(now.getTime() - (i + 1) * 60_000).toISOString(),
      })),
    ];
    expect(estimateSecondsPerIdea("light", manyReviews, now)).toBeCloseTo((200 * 10 + 10 * 20) / 210, 5);

    // High miss rate adds bounded retry overhead (capped at +50%), and never creates empty sessions.
    const allMissesSlow: DurationReviewSample[] = Array.from({ length: 100 }, (_, i) => ({
      pace: "deep",
      grade: "again",
      durationMs: 280_000,
      reviewedAt: new Date(now.getTime() - (i + 1) * 60_000).toISOString(),
    }));
    const sec = estimateSecondsPerIdea("deep", allMissesSlow, now);
    const expectedBase = (100 * 280 + 10 * 60) / 110;
    expect(sec).toBeCloseTo(expectedBase * 1.5, 5);
    expect(sessionBudgetLimit(2, "deep", allMissesSlow, now)).toBe(1);
    expect(estimateSessionMinutes(0, "light", [], now)).toBe(0);
  });

  it("bypasses sessionSize on minutes and allDue, enforces max 100, and leaves untimed unchanged", () => {
    const due = Array.from({ length: 110 }, (_, i) => dueItem(`d${i}`, "review", -(i + 1)));
    const fresh = Array.from({ length: 5 }, (_, i) => dueItem(`n${i}`, "new", -1));
    const future = [dueItem("f1", "review", 48)];
    const all = [...due, ...fresh, ...future];

    // Untimed respects sessionSize and omits totalDue / hasMoreDue / estimatedMinutes.
    const untimed = planSession(all, now, { pace: "light", sessionSize: 3 });
    expect(untimed.items).toHaveLength(3);
    expect(untimed.totalDue).toBeUndefined();
    expect(untimed.hasMoreDue).toBeUndefined();
    expect(untimed.estimatedMinutes).toBeUndefined();

    // Explicit minutes bypasses sessionSize=3 -> 15 items for 5 min light.
    const timed = planSession(all, now, { pace: "light", sessionSize: 3, minutes: 5 });
    expect(timed.items).toHaveLength(15);
    expect(timed.totalDue).toBe(110);
    expect(timed.hasMoreDue).toBe(true);
    expect(timed.estimatedMinutes).toBe(5);

    // allDue returns only started due (no new, no ahead), bypasses sessionSize, caps at 100.
    const allDueRes = planSession(all, now, { pace: "light", sessionSize: 3, allDue: true });
    expect(allDueRes.items).toHaveLength(100);
    expect(allDueRes.items.every((i) => i.entry.state.phase !== "new")).toBe(true);
    expect(allDueRes.totalDue).toBe(110);
    expect(allDueRes.hasMoreDue).toBe(true);
    expect(allDueRes.estimatedMinutes).toBe(Math.ceil((100 * 20) / 60));

    // A due idea must not be left out as an optional deep question.
    for (const budget of [{ allDue: true }, { minutes: 2 as const }]) {
      const session = planSession(due.slice(0, 3), now, { ...budget, recalledIds: new Set(["d0"]) });
      expect(session.bridge).toBeUndefined();
      expect(session.items).toHaveLength(3);
      expect(session.hasMoreDue).toBe(false);
    }

    // allDue with only new/future ideas returns empty.
    const onlyNew = planSession([...fresh, ...future], now, { pace: "deep", sessionSize: 5, allDue: true });
    expect(onlyNew.items).toHaveLength(0);
    expect(onlyNew.totalDue).toBe(0);
    expect(onlyNew.hasMoreDue).toBe(false);
    expect(onlyNew.estimatedMinutes).toBe(0);

    // Conflicts throw RangeError.
    expect(() => planSession(all, now, { minutes: 5, allDue: true })).toThrow(RangeError);
    expect(() => planSession(all, now, { minutes: 5, limit: 10 })).toThrow(RangeError);
    expect(() => planSession(all, now, { allDue: true, limit: 10 })).toThrow(RangeError);
    expect(() => planSession(all, now, { minutes: 5, ahead: true })).toThrow(RangeError);
    expect(() => planSession(all, now, { allDue: true, ahead: true })).toThrow(RangeError);
  });
});

describe("planPractice target form", () => {
  it("puts suggested idea first, targets deep form, rotates cards, falls back if missing, and leaves other ideas ordinary", () => {
    const suggested: ScheduledIdea = {
      idea: makeIdea("s", [
        { id: "s-r", form: "recall", prompt: "R", answer: "A", media: [] },
        { id: "s-e1", form: "explain", prompt: "E1", media: [] },
        { id: "s-e2", form: "explain", prompt: "E2", media: [] },
      ]),
      state: { ...newSchedulingState(now), phase: "review", reps: 2 },
      status: "active",
    };
    const other: ScheduledIdea = {
      idea: makeIdea("o", [
        { id: "o-r", form: "recall", prompt: "OR", answer: "OA", media: [] },
        { id: "o-e", form: "explain", prompt: "OE", media: [] },
      ]),
      state: { ...newSchedulingState(now), phase: "review", reps: 2 },
      status: "active",
    };
    const practiced = new Map([["s", { count: 1, lastAt: "2026-12-20T11:00:00.000Z" }]]);
    // Even though "s" was practiced more recently than "o", target puts "s" first with its explain card (rotated by reps+count=3 -> index 1).
    const first = planPractice([other, suggested], now, {
      pace: "light",
      practiced,
      target: { ideaId: "s", form: "explain" },
    });
    expect(first.map((x) => x.entry.idea.id)).toEqual(["s", "o"]);
    expect(first[0]!.card.id).toBe("s-e2");
    // Other idea is NOT forced to explain: stays on light-pace recall.
    expect(first[1]!.card.form).toBe("recall");

    // Next practice rotates back to s-e1.
    const next = planPractice([other, suggested], now, {
      pace: "light",
      practiced: new Map([["s", { count: 2, lastAt: "2026-12-20T11:30:00.000Z" }]]),
      target: { ideaId: "s", form: "explain" },
    });
    expect(next[0]!.card.id).toBe("s-e1");

    // Missing target form falls back cleanly to pickCard.
    const fallback = planPractice([other, suggested], now, {
      pace: "light",
      target: { ideaId: "s", form: "tell" as Form },
    });
    expect(fallback[0]!.entry.idea.id).toBe("s");
    expect(fallback[0]!.card.form).toBe("recall");
  });
});

describe("weeklySummary & shared retention replay", () => {
  it("attributes a retry reason to its own review without counting the retry again", () => {
    const miss = { ideaId: "a", form: "apply", grade: "again" } as const;
    const reviews: Review[] = [
      { ...miss, id: "first", reviewedAt: "2026-12-19T10:00:00Z" },
      { ...miss, id: "retry", failureReason: "confused", reviewedAt: "2026-12-19T10:01:00Z" },
      { ...miss, id: "earlier", failureReason: "forgot", reviewedAt: "2026-12-19T10:00:30Z" },
      { ...miss, id: "future", failureReason: "unclear_card", reviewedAt: "2026-12-21T10:00:00Z" },
    ];
    const summary = weeklySummary([dueItem("a")], reviews, now, { timeZone: "UTC" });
    expect(summary).toMatchObject({
      attempts: 1, again: 1,
      difficulties: [{ reviewId: "first", misses: 1, failureReason: "confused", reasonReviewId: "retry" }],
    });
  });

  it("returns null without timezone and computes 7-day active first attempts, difficulties, and spaced successes", () => {
    const scheduler = createScheduler();
    const a = dueItem("a", "review", 24);
    const b = dueItem("b", "review", 24);
    const archived: ScheduledIdea = { ...dueItem("c", "review", 24), status: "archived" };

    const reviews: Review[] = [
      // Idea a: settled on Dec 10 with easy (due Dec 17), then reviewed on Dec 19 (due, >=24h -> spaced success!).
      { id: "r-a0", ideaId: "a", form: "recall", grade: "easy", reviewedAt: "2026-12-10T08:00:00.000Z" },
      { id: "r-a1", ideaId: "a", form: "apply", grade: "good", reviewedAt: "2026-12-19T10:00:00.000Z" },
      // Same-day early retry on Dec 19: does not count as another first attempt of (a, apply, Dec 19) or spaced success.
      { id: "r-a2", ideaId: "a", form: "apply", grade: "easy", reviewedAt: "2026-12-19T11:00:00.000Z" },
      // Idea b: missed first attempt on Dec 18 (with failureReason) and recovered later that day.
      { id: "r-b0", ideaId: "b", form: "recall", grade: "again", failureReason: "confused", reviewedAt: "2026-12-18T09:00:00.000Z" },
      { id: "r-b1", ideaId: "b", form: "recall", grade: "good", reviewedAt: "2026-12-18T09:10:00.000Z" },
      // Archived idea c: excluded from weekly stats.
      { id: "r-c0", ideaId: "c", form: "recall", grade: "easy", reviewedAt: "2026-12-10T08:00:00.000Z" },
      { id: "r-c1", ideaId: "c", form: "recall", grade: "good", reviewedAt: "2026-12-19T08:00:00.000Z" },
    ];

    expect(weeklySummary([a, b, archived], reviews, now, { timeZone: null })).toBeNull();

    const analysis = analyzeRetention(reviews, now, { scheduler });
    expect(analysis.rate).toBe(retention(reviews, now, { scheduler }));

    const weekly = weeklySummary([a, b, archived], reviews, now, {
      timeZone: "UTC",
      spacedEvents: analysis.events,
    });
    expect(weekly).toEqual({
      from: "2026-12-14",
      to: "2026-12-20",
      daysActive: 2,
      attempts: 2,
      again: 1,
      byForm: [
        { form: "recall", attempts: 1, again: 1 },
        { form: "apply", attempts: 1, again: 0 },
      ],
      spacedSuccesses: 1,
      difficulties: [
        {
          ideaId: "b",
          notebookId: "nb1",
          title: "Idea b",
          form: "recall",
          reviewId: "r-b0",
          reviewedAt: "2026-12-18T09:00:00.000Z",
          misses: 1,
          failureReason: "confused",
        },
      ],
      successes: [
        {
          ideaId: "a",
          notebookId: "nb1",
          title: "Idea a",
          form: "apply",
          reviewId: "r-a1",
          reviewedAt: "2026-12-19T10:00:00.000Z",
          grade: "good",
          elapsedDays: 9,
        },
      ],
    });
  });
});
