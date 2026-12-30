import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  analyzeNotebookHealth,
  cardTextCheck,
  createMnemiaServer,
  findDuplicateMatches,
  hasPromptSpoiler,
  ideaOutline,
  jsonFileStore,
  memoryStore,
  notebookSuggestions,
  SERVER_INSTRUCTIONS,
  type Store,
} from "./index.js";

async function connect(store: Store = memoryStore(), now = () => new Date("2026-12-20T12:00:00.000Z")) {
  const handler = createMcpHandler(() => createMnemiaServer(store, { now }), { responseMode: "auto" });
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(transport);
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text: string }[])[0]!.text;
    return { isError: r.isError === true, data: r.isError ? text : JSON.parse(text) };
  };
  return { client, handler, tool, store };
}

describe("MCP backend enhancements", () => {
  it("roundtrips voluntary failureReason only for again, keeps duplicate retries append-only, and exposes reasons in study/teach/health", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mnemia-reason-"));
    try {
      let clock = new Date("2026-12-10T10:00:00.000Z");
      const fileStore = jsonFileStore(join(dir, "store.json"), { now: () => clock });
      const { client, handler, tool } = await connect(fileStore, () => clock);

      const nb = (await tool("create_notebook", { title: "Biology", language: "en" })).data;
      const added = (
        await tool("add_ideas", {
          notebookId: nb.id,
          ideas: [
            {
              title: "Mitochondria synthesize ATP via oxidative phosphorylation",
              rubric: ["Uses proton gradient across inner membrane"],
              topics: ["metabolism"],
              cards: [
                { form: "recall", prompt: "How do mitochondria generate most cellular ATP?", answer: "By oxidative phosphorylation across the inner membrane." },
                { form: "apply", prompt: "What happens to ATP output if the inner membrane becomes leaky to protons?", answer: "Oxidative phosphorylation stalls because the proton gradient collapses." },
              ],
            },
          ],
        })
      ).data;
      const ideaId = added.ids[0] as string;
      await tool("accept_ideas", { ideaIds: [ideaId] });

      clock = new Date("2026-12-12T10:00:00.000Z");
      // Non-again rejects failureReason.
      const bad = await tool("record_review", { ideaId, form: "recall", grade: "good", failureReason: "forgot" });
      expect(bad.isError).toBe(true);

      // Again with failureReason succeeds and roundtrips through jsonFileStore.
      const revId = "rev-reason-1";
      const ok = await tool("record_review", {
        reviewId: revId,
        ideaId,
        form: "recall",
        grade: "again",
        failureReason: "unclear_card",
      });
      expect(ok.isError).toBe(false);

      // Duplicate retry with same id is append-only (does not overwrite original failureReason).
      const retry = await tool("record_review", {
        reviewId: revId,
        ideaId,
        form: "recall",
        grade: "again",
        failureReason: "confused",
      });
      expect(retry.isError).toBe(false);
      expect(retry.data.duplicate).toBe(true);

      // Re-open jsonFileStore from disk to confirm persistence.
      const reloaded = jsonFileStore(join(dir, "store.json"), { now: () => clock });
      const reviews = await reloaded.listReviews();
      expect(reviews).toHaveLength(1);
      expect(reviews[0]!.failureReason).toBe("unclear_card");

      // Record a second miss with confused to verify study, teach, and health exposure.
      clock = new Date("2026-12-12T10:05:00.000Z");
      await tool("record_review", { ideaId, form: "apply", grade: "again", failureReason: "confused" });

      const study = (await tool("get_learning_context", { goal: "study" })).data;
      expect(study.weak[0].recentMisses.reasons).toEqual({ unclear_card: 1, confused: 1 });
      expect(study.guide).toContain("unclear_card");

      const teach = (await tool("get_learning_context", { goal: "teach", topic: "metabolism" })).data;
      expect(teach.ideas[0]).toMatchObject({
        id: ideaId,
        forms: ["recall", "apply"],
        lastAttempt: { grade: "again", form: "apply", failureReason: "confused" },
        recentFailureReasons: { unclear_card: 1, confused: 1 },
      });

      const health = (await tool("get_learning_context", { goal: "health" })).data;
      expect(health.candidates[0].signals).toContain("unclear-card");
      expect(health.candidates[0].signals).toContain("confusion-contrast");
      expect(health.candidates[0].recentMisses.reasons).toEqual({ unclear_card: 1, confused: 1 });

      const signals = async () => (await tool("get_learning_context", { goal: "health" })).data.candidates[0].signals;
      await tool("update_settings", { timeZone: "America/Chicago" });
      clock = new Date("2026-12-13T01:00:00Z");
      await tool("record_review", { ideaId, form: "apply", grade: "again", failureReason: "did_not_understand" });
      expect(await signals()).not.toContain("missing-prerequisite"); // Still Dec 12 locally.
      clock = new Date("2026-12-13T07:00:00Z");
      await tool("record_review", { ideaId, form: "apply", grade: "again" });
      expect(await signals()).toContain("missing-prerequisite");

      await client.close();
      await handler.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ranks teach exact topics > title/rubric > terms > neighbors, bounds to 5, and adds goal apply + learning_apply prompt", async () => {
    let clock = new Date("2026-12-10T10:00:00.000Z");
    const store = memoryStore(undefined, { now: () => clock });
    const { client, handler, tool } = await connect(store, () => clock);

    expect(SERVER_INSTRUCTIONS).toContain("practiceForm");
    expect(SERVER_INSTRUCTIONS).not.toContain("Ask only a recall card");

    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    expect(prompts).toContain("learning_apply");
    const applyPrompt = await client.getPrompt({ name: "learning_apply" });
    const promptText = (applyPrompt.messages[0]!.content as { text: string }).text;
    expect(promptText).toContain('goal "apply"');
    expect(promptText).toContain("add_cards");

    const nb = (await tool("create_notebook", { title: "Systems", language: "en" })).data;
    const mk = (title: string, topics: string[], rubric: string[]) => ({
      title,
      topics,
      rubric,
      cards: [
        { form: "recall" as const, prompt: `What explains ${title}?`, answer: rubric[0]! },
        { form: "explain" as const, prompt: `Explain ${title} in your own words.` },
      ],
    });
    const added = (
      await tool("add_ideas", {
        notebookId: nb.id,
        ideas: [
          mk("Neighbor contrast idea", ["storage"], ["Contrasts with sequential scans"]),
          mk("Term match idea", ["btree"], ["Balanced tree structure"]),
          mk("Rubric mention idea", ["sql"], ["Mentions composite indexing behavior"]),
          mk("Exact topic idea", ["indexing"], ["Equality columns go before range columns"]),
          mk("Second term match", ["query"], ["Uses btree lookups"]),
          mk("Extra exact topic", ["indexing"], ["Covering index avoids table lookups"]),
        ],
      })
    ).data;
    const [neighborId, termId, rubricId, exactId1, termId2, exactId2] = added.ids as string[];
    await tool("accept_ideas", { ideaIds: added.ids });
    await tool("link_ideas", { links: [{ from: exactId1!, to: neighborId!, type: "contrast" }] });

    clock = new Date("2026-12-12T10:00:00.000Z");
    await tool("record_review", { ideaId: exactId1, form: "explain", grade: "easy" });

    // Even requesting limit=20 is bounded to 5; exact topics come before rubric match, then terms, then contrast neighbor.
    const teach = (
      await tool("get_learning_context", {
        goal: "teach",
        topic: "indexing",
        terms: ["btree"],
        limit: 20,
      })
    ).data;
    expect(teach.ideas).toHaveLength(5);
    expect(teach.ideas.slice(0, 2).map((i: { id: string }) => i.id)).toEqual([exactId1, exactId2]);
    expect(teach.ideas[2].id).toBe(rubricId);
    expect(teach.ideas[3].id).toBe(termId);
    expect(teach.ideas[4].id).toBe(termId2);
    expect(teach.ideas[0]).toMatchObject({ forms: ["recall", "explain"], lastAttempt: { form: "explain", grade: "easy" } });

    // Goal apply returns single settled idea with forms & rubric and does not grade or mutate reviews.
    const applyCtx = (await tool("get_learning_context", { goal: "apply", focusId: exactId1 })).data;
    expect(applyCtx).toMatchObject({
      goal: "apply",
      enoughSettled: true,
      focus: { id: exactId1, forms: ["recall", "explain"] },
    });
    expect(applyCtx.guide).toContain("add_cards");
    expect(applyCtx.guide).toContain("never grade");
    expect(await store.listReviews()).toHaveLength(1);

    await client.close();
    await handler.close();
  });

  it("supports minutes (2/5/10) and allDue on get_review_session, rejects conflicts, and returns weekly in get_stats", async () => {
    let clock = new Date("2026-12-01T10:00:00.000Z");
    const store = memoryStore(undefined, { now: () => clock });
    const { client, handler, tool } = await connect(store, () => clock);

    await tool("update_settings", { timeZone: "UTC", sessionSize: 2 });
    const nb = (await tool("create_notebook", { title: "Math", language: "en" })).data;
    const batch = Array.from({ length: 8 }, (_, i) => ({
      title: `Theorem ${i + 1} holds under condition ${i + 1}`,
      topics: [`t${i}`],
      rubric: [`Proof mechanism ${i + 1}`],
      cards: [{ form: "recall" as const, prompt: `Why does theorem ${i + 1} hold?`, answer: `Because condition ${i + 1} holds.` }],
    }));
    const { ids } = (await tool("add_ideas", { notebookId: nb.id, ideas: batch })).data as { ids: string[] };
    await tool("accept_ideas", { ideaIds: ids });

    // Start 5 ideas on Dec 2 (3 easy -> settled; 2 again -> learning); leave 3 as new.
    clock = new Date("2026-12-02T10:00:00.000Z");
    const empty = (await tool("get_review_session", { allDue: true })).data;
    expect(empty.empty).toMatchObject({ reason: "no_started_ideas_due", scheduled: 0, nextDue: null });
    for (let i = 0; i < 3; i += 1) {
      await tool("record_review", { ideaId: ids[i], form: "recall", pace: "light", grade: "easy" });
    }
    for (let i = 3; i < 5; i += 1) {
      await tool("record_review", { ideaId: ids[i], form: "recall", pace: "light", grade: "again" });
    }

    // Move to Dec 20 so all 5 started ideas are due + 3 new are ready.
    clock = new Date("2026-12-20T10:00:00.000Z");
    // Untimed respects sessionSize=2 and omits totalDue/hasMoreDue/estimatedMinutes.
    const untimed = (await tool("get_review_session", { pace: "light" })).data;
    expect(untimed.items).toHaveLength(2);
    expect(untimed).not.toHaveProperty("totalDue");
    expect(untimed).not.toHaveProperty("hasMoreDue");
    expect(untimed).not.toHaveProperty("estimatedMinutes");

    // minutes=2 bypasses sessionSize=2 (with 2/5 recent misses, retry overhead trims 6 -> 5 items).
    const twoMin = (await tool("get_review_session", { pace: "light", minutes: 2 })).data;
    expect(twoMin.items).toHaveLength(5);
    expect(twoMin.totalDue).toBe(5);
    expect(twoMin.hasMoreDue).toBe(false);
    expect(twoMin.estimatedMinutes).toBe(2);

    // minutes=5 bypasses sessionSize=2 and includes both due (5) and new (3) -> 8 items.
    const fiveMin = (await tool("get_review_session", { pace: "light", minutes: 5 })).data;
    expect(fiveMin.items).toHaveLength(8);
    expect(fiveMin.totalDue).toBe(5);
    expect(fiveMin.hasMoreDue).toBe(false);
    expect(fiveMin.estimatedMinutes).toBeGreaterThanOrEqual(3);

    // allDue=true bypasses sessionSize=2 and includes ONLY started due (5 items, 0 new).
    const allDue = (await tool("get_review_session", { pace: "light", allDue: true })).data;
    expect(allDue.items).toHaveLength(5);
    expect(allDue.items.every((i: { isNew: boolean }) => !i.isNew)).toBe(true);
    expect(allDue.totalDue).toBe(5);
    expect(allDue.hasMoreDue).toBe(false);
    expect(allDue.estimatedMinutes).toBe(2);

    // Conflicts are rejected.
    expect((await tool("get_review_session", { minutes: 5, allDue: true })).isError).toBe(true);
    expect((await tool("get_review_session", { minutes: 5, limit: 3 })).isError).toBe(true);
    expect((await tool("get_review_session", { allDue: true, limit: 3 })).isError).toBe(true);

    // Complete one spaced success on Dec 20 and check get_stats.weekly.
    const rev = (await tool("record_review", { ideaId: ids[0], form: "recall", pace: "light", grade: "good" })).data;
    const stats = (await tool("get_stats")).data;
    expect(stats.weekly).toMatchObject({
      from: "2026-12-14",
      to: "2026-12-20",
      daysActive: 1,
      attempts: 1,
      again: 0,
      spacedSuccesses: 1,
      successes: [{ ideaId: ids[0], reviewId: rev.reviewId, form: "recall", grade: "good", elapsedDays: 18 }],
    });

    await client.close();
    await handler.close();
  });

  it("warns on duplicates in add_ideas with matching IDs and enrichment guidance, warns on repeated prompts in add_cards, and detects health signals conservatively", async () => {
    const store = memoryStore();
    const { client, handler, tool } = await connect(store);
    const nb = (await tool("create_notebook", { title: "DB", language: "en" })).data;

    const first = (
      await tool("add_ideas", {
        notebookId: nb.id,
        ideas: [
          {
            title: "Composite B-tree indexes place equality columns before range columns",
            rubric: ["Keeps range scan contiguous on the leftmost prefix"],
            topics: ["sql"],
            cards: [
              {
                form: "recall",
                prompt: "Why do equality columns come before range columns in a composite B-tree index?",
                answer: "So the B-tree narrows to one prefix before scanning the range.",
              },
            ],
          },
        ],
      })
    ).data;
    const existingId = first.ids[0] as string;

    // Near-duplicate idea triggers warning mentioning existing ID and enrichment guidance.
    const dup = await tool("add_ideas", {
      notebookId: nb.id,
      ideas: [
        {
          title: "Composite B-tree indexes put equality columns before range columns",
          rubric: ["Leftmost prefix keeps range scans contiguous"],
          topics: ["sql"],
          cards: [
            {
              form: "recall",
              prompt: "Why should equality filters precede range filters in composite B-tree indexes?",
              answer: "To keep the range scan narrow on a single prefix.",
            },
          ],
        },
      ],
    });
    expect(dup.isError).toBe(true);
    expect(dup.data).toContain(existingId);
    expect(dup.data).toContain("add_cards");
    expect(dup.data).toContain("warningsReviewed");

    const linked = {
      title: "Composite B-tree indexes put equality columns before range columns",
      rubric: ["Different leading columns change which queries can use the index."],
      cards: [{ form: "recall", prompt: "What happens when the equality predicate is removed?", answer: "The range scan loses its fixed prefix." }],
      links: [{ type: "contrast", ideaId: existingId }],
    };
    const propose = (idea: typeof linked) => tool("add_ideas", { notebookId: nb.id, ideas: [idea] });
    expect((await propose({ ...linked, links: [{ type: "related", ideaId: existingId }] })).isError).toBe(true);
    expect((await propose({ ...linked, title: "Composite B-tree indexes place equality columns before range columns" })).isError).toBe(true);
    expect((await propose(linked)).isError).toBe(false);

    // Repeated prompt in add_cards triggers warning; warningsReviewed overrides.
    const repeatCard = await tool("add_cards", {
      ideaId: existingId,
      cards: [
        {
          form: "recall",
          prompt: "Why do equality columns come before range columns in a composite B-tree index?",
          answer: "Because of the leftmost prefix rule.",
        },
      ],
    });
    expect(repeatCard.isError).toBe(true);
    expect(repeatCard.data).toContain("repeats existing card");

    const overrideCard = await tool("add_cards", {
      ideaId: existingId,
      cards: [
        {
          form: "apply",
          prompt: "Queries filter WHERE status = ? AND created_at > ?. Which composite index order fits best?",
          answer: "(status, created_at) so equality narrows before the range scan.",
        },
      ],
    });
    expect(overrideCard.isError).toBe(false);

    // Pure health checks: spoiler detection and abstaining on short uncertain titles.
    expect(
      hasPromptSpoiler({
        cards: [{ id: "c1", form: "recall", prompt: "What molecule (ATP) stores energy in cells?", answer: "ATP", media: [] }],
      }),
    ).toBe(true);
    expect(
      hasPromptSpoiler({
        cards: [{ id: "c1", form: "recall", prompt: "Which molecule stores short-term energy in cells?", answer: "ATP", media: [] }],
      }),
    ).toBe(false);

    const existingItems = await store.listIdeas(nb.id);
    // Abstain on vague 2-word title that is not exact match.
    expect(findDuplicateMatches([{ title: "SQL index" }], existingItems)[0]!.matches).toEqual([]);
    const filler = { ...existingItems[0]!, idea: { ...existingItems[0]!.idea, title: "Other" } };
    const large = [...Array(2000).fill(filler), ...existingItems];
    const tail = findDuplicateMatches([{ title: existingItems[0]!.idea.title }], large);
    expect(tail[0]!.matches[0]?.ideaId).toBe(existingId);
    const healthOut = analyzeNotebookHealth(existingItems, [], new Date("2026-12-20T12:00:00.000Z"));
    expect(healthOut.activeCount).toBe(0);
    expect(notebookSuggestions(existingItems, [], new Date("2026-12-20T12:00:00.000Z")).suggestions).toEqual([]);

    await client.close();
    await handler.close();
  });

  it("health of one notebook notices a prerequisite still being learned in another notebook", async () => {
    let clock = new Date("2026-12-20T12:00:00.000Z");
    const { client, handler, tool } = await connect(memoryStore(), () => clock);
    const idea = async (title: string, links: { type: string; ideaId: string }[] = []) => {
      const { id: notebookId } = (await tool("create_notebook", { title, language: "en" })).data;
      const cards = [{ form: "recall", prompt: `Why does ${title} matter for a cell?`, answer: "It stores the energy." }];
      const { ids } = (await tool("add_ideas", { notebookId, ideas: [{ title, rubric: ["Names the mechanism."], cards, links }] })).data;
      await tool("accept_ideas", { ideaIds: ids });
      return { notebookId, id: ids[0] as string };
    };
    const gradient = await idea("A proton gradient");
    const synthesis = await idea("The synthesis of ATP", [{ type: "prerequisite", ideaId: gradient.id }]);
    clock = new Date("2026-12-22T12:00:00.000Z");
    await tool("record_review", { ideaId: synthesis.id, form: "recall", grade: "again", failureReason: "did_not_understand" });

    const health = (await tool("get_learning_context", { goal: "health", notebookId: synthesis.notebookId })).data;
    expect(health.candidates).toMatchObject([{ id: synthesis.id, relatedIds: [gradient.id] }]);
    expect(health.candidates[0].signals).toContain("unmastered-prerequisite");

    await client.close();
    await handler.close();
  });

  it("finds the same health signals from outlines and card checks as from whole ideas", async () => {
    const store = memoryStore();
    const { client, handler, tool } = await connect(store);
    const nb = (await tool("create_notebook", { title: "Cells", language: "en" })).data;
    const samePrompt = "Why does a cell keep a proton gradient across its inner membrane?";
    const { ids } = (
      await tool("add_ideas", {
        notebookId: nb.id,
        warningsReviewed: true,
        ideas: [
          ["Gradients store energy for synthesis", samePrompt, "Protons flowing back drive the synthase."],
          ["Membranes separate charge", samePrompt, "Because the separation holds potential energy."],
          ["Short-term energy carriers", "What molecule (ATP) stores energy in cells?", "ATP"],
        ].map(([title, prompt, answer]) => ({ title, rubric: ["Names the mechanism."], cards: [{ form: "recall", prompt, answer }] })),
      })
    ).data as { ids: string[] };
    await tool("accept_ideas", { ideaIds: ids });

    const now = new Date("2026-12-20T12:00:00.000Z");
    const [first, ...rest] = await store.listIdeas(nb.id);
    // The last ideas fall outside the search index and are analyzed on their own.
    const filler = Array.from({ length: 2000 }, (_, i) => ({ ...first!, idea: { ...first!.idea, id: `filler-${i}`, title: `Filler ${i}`, cards: [] } }));
    const whole = [first!, ...filler, ...rest];
    const outlines = whole.map((i) => ({ ...i, idea: ideaOutline(i.idea) }));
    const cardChecks = new Map(whole.map((i) => [i.idea.id, cardTextCheck(i.idea)]));
    const expected = notebookSuggestions(whole, [], now, { limit: 5000 });
    const signals = new Map(expected.suggestions.map((s) => [s.ideaId, s.signals]));
    expect(signals.get(ids[1]!)).toContain("possible-overlap");
    expect(signals.get(ids[2]!)).toContain("prompt-spoiler");
    expect(notebookSuggestions(outlines, [], now, { limit: 5000, cardChecks })).toEqual(expected);
    // Asking for fewer gives the first ones and still counts all of them.
    expect(notebookSuggestions(outlines, [], now, { limit: 7, cardChecks }).suggestions).toEqual(expected.suggestions.slice(0, 7));
    expect(analyzeNotebookHealth(outlines, [], now, { keep: 7, cardChecks }).flagged).toBe(expected.suggestions.length);

    await client.close();
    await handler.close();
  });
});
