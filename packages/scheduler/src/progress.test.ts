import { describe, expect, it } from "vitest";
import type { Review } from "@mnemia/format";
import { learningProgress } from "./progress.js";

const now = new Date("2026-12-12T12:00:00Z");
const active = new Set(["a", "b"]);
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
      practiceIdeaId: null,
    });
    expect(progress(today, yesterday)?.practiceIdeaId).toBe("a");
    expect(progress(today, { ...today, form: "apply", id: "3" })?.practiceIdeaId).toBeNull();
  });
  it("excludes future, invalid, inactive and old observations, includes local day 30", () => {
    expect(learningProgress(active, [today], now, null)).toBeNull();
    expect(progress(review("1", "2026-11-13T06:00"), review("2", "2026-11-13T05:59"),
      review("3", "2026-12-12T12:01"), { ...today, ideaId: "gone" }, { ...today, reviewedAt: "bad" })).toEqual({
      byForm: [{ form: "recall", attempts: 1, again: 1 }], practiceIdeaId: null,
    });
  });
  it("suppresses stale suggestions and breaks ties deterministically", () => {
    expect(progress(review("1", "2026-12-02T12:00"), review("2", "2026-12-05T12:00"))?.practiceIdeaId).toBeNull();
    const rows = [yesterday, today, { ...yesterday, ideaId: "b", id: "3" }, { ...today, ideaId: "b", id: "4" }];
    expect(progress(...rows)?.practiceIdeaId).toBe("b");
    expect(progress(...rows.reverse())).toEqual(progress(...rows.slice().reverse()));
  });
});
