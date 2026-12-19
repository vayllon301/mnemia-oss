import { describe, expect, it } from "vitest";
import type { Review } from "@mnemia/format";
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
