import { describe, expect, it } from "vitest";
import type { Idea, IdeaStatus } from "@silgori/format";
import { newSchedulingState } from "@silgori/scheduler";
import {
  analyzeNotebookHealth,
  cardTextCheck,
  findDuplicateMatches,
  hasPromptSpoiler,
  type DuplicateCandidateInput,
  type DuplicateCheckResult,
  type HealthIdeaInput,
} from "./health.js";
import { hasIdeaWarnings, proposalWarnings } from "./proposal.js";
import { exactKey, hasMoreWordsThan, normalizeForMatch, normalizeText, topicWords } from "./text.js";

/*
 * The text checks take shortcuts (tables, an inverted index, answers that are too long to matter). Here each one is compared
 * with the plain definition it stands for, over generated text.
 */

const reference = {
  normalizeForMatch: (text: string) =>
    text.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim(),
  normalizeText: (text: string) =>
    text.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, " ").trim(),
  topicWords: (text: string) =>
    text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, " ").trim(),
  exactKey: (text: string) => text.trim().normalize("NFC").toLowerCase().replace(/\s+/g, " "),
};

function random(seed: number) {
  let state = seed;
  const next = () => (state = (state * 1_664_525 + 1_013_904_223) >>> 0) / 2 ** 32;
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <T>(list: readonly T[]): T => list[int(list.length)]! };
}
type Random = ReturnType<typeof random>;

const WORDS = [
  "la", "mitocondria", "energía", "célula", "ATP", "Σίσυφος", "de", "produce", "ÁCIDO", "ácido", "C++", "C#", "or", "o", "ou",
  "oder", "yes", "no", "sí", "verdadero", "İstanbul", "ﬁn", "½", "CO₂", "CO2", "名前", "naïve", "e\u0301xito", "éxito",
  "tab\tulado", "doble  espacio", " nbsp\u00a0", "2024", "Enumera", "las", "tres", "fases", "glucólisis", "respiración",
  "Krebs", "cadena", "electrones", "membrana", "interna", "externa", "hígado", "—", "…", "“cita”", "¿por", "qué?", "A", "B:",
  "proton", "pump", "gradient", "\u{1D400}", "ñandú", "Ñandú", "`código`",
];
const sentence = ({ int, next, pick }: Random, max: number) =>
  Array.from({ length: 1 + int(max) }, () => pick(WORDS)).join(next() < 0.05 ? "  " : " ") + (next() < 0.3 ? "?" : "");

describe("text folding", () => {
  const folders = { normalizeForMatch, normalizeText, topicWords, exactKey };

  it("folds every character like its Unicode definition", () => {
    for (const name of Object.keys(folders) as (keyof typeof folders)[]) {
      const wrong: string[] = [];
      for (let code = 0; code <= 0xffff; code += 1) {
        const char = String.fromCharCode(code);
        // The tables end before 0x2400; from there on, one place in the text is enough.
        for (const text of code < 0x2400 ? [char, `a${char}b`, `Á ${char}`] : [`a${char}b`]) {
          if (folders[name](text) !== reference[name](text)) wrong.push(code.toString(16));
        }
      }
      expect(wrong, name).toEqual([]);
    }
    // Every character with every folder: 0.2 s on a laptop, over 2 s on a busy CI machine.
  }, 30_000);

  it("folds sentences like their Unicode definition", () => {
    const rnd = random(7);
    const texts = Array.from({ length: 4_000 }, () => sentence(rnd, 12));
    texts.push("", " ", "é".repeat(5_000), "a ".repeat(3_000));
    for (const name of Object.keys(folders) as (keyof typeof folders)[]) {
      expect(texts.map(folders[name]), name).toEqual(texts.map(reference[name]));
    }
  });

  it("only calls a text long when its folded form is", () => {
    const rnd = random(11);
    let long = 0;
    for (let i = 0; i < 8_000; i += 1) {
      const text = sentence(rnd, 9);
      for (const fold of [reference.normalizeForMatch, reference.normalizeText]) {
        if (!hasMoreWordsThan(text, 4)) continue;
        long += 1;
        expect(fold(text).split(" ").length, text).toBeGreaterThan(4);
      }
    }
    expect(long).toBeGreaterThan(1_000);
  });
});

/** Ideas that repeat titles, questions and words from a small pool, so the checks find plenty. */
function world(rnd: Random, size: number, pool: number): HealthIdeaInput[] {
  const { int, next, pick } = rnd;
  const titles = Array.from({ length: pool }, () => sentence(rnd, 7));
  const prompts = Array.from({ length: Math.max(4, size >> 2) }, () => sentence(rnd, 9));
  return Array.from({ length: size }, (_, i): HealthIdeaInput => {
    const idea: Idea = {
      id: `i${i}`,
      notebookId: `n${int(3)}`,
      title: next() < 0.4 ? pick(titles) : next() < 0.6 ? `${pick(titles)} ${pick(WORDS)}` : sentence(rnd, 8),
      rubric: Array.from({ length: 1 + int(4) }, () => sentence(rnd, 8)),
      topics: Array.from({ length: int(3) }, () => pick(["Bio", "bio", "Física", " bio ", "x"])),
      links: next() < 0.2 ? [{ type: pick(["contrast", "prerequisite", "related"] as const), ideaId: `i${int(size)}` }] : [],
      cards: Array.from({ length: 1 + int(3) }, (_, k) => ({
        id: `c${i}-${k}`,
        form: pick(["recall", "apply", "explain"] as const),
        prompt: next() < 0.3 ? pick(prompts) : sentence(rnd, 10),
        ...(next() < 0.9 ? { answer: sentence(rnd, next() < 0.5 ? 3 : 12) } : {}),
        media: next() < 0.05 ? [{ kind: "image" as const, url: "https://example.com/a.svg", alt: sentence(rnd, 4) }] : [],
      })) as Idea["cards"],
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const status: IdeaStatus = next() < 0.9 ? "active" : "inbox";
    return { idea, state: newSchedulingState(new Date(idea.createdAt)), status };
  });
}

/** The words of `WORDS` with three letters or more that are too common to count. */
const STOPWORDS = new Set(["las", "por", "que", "oder", "tres"]);
const contentWords = (text: string) => [
  ...new Set(reference.normalizeText(text).split(" ").filter((w) => w.length >= 3 && !STOPWORDS.has(w))),
];
const shared = (a: readonly string[], b: readonly string[]) => a.filter((w) => b.includes(w)).length;
const jaccard = (a: readonly string[], b: readonly string[]) => (a.length + b.length === 0 ? 0 : shared(a, b) / (a.length + b.length - shared(a, b)));

/** Precomputed plain-definition representation of `existing` so repeated candidate checks avoid re-normalizing every idea. */
function preparePlainExisting(existing: readonly HealthIdeaInput[]) {
  const target = existing.map(({ idea }) => ({
    title: reference.exactKey(idea.title),
    words: contentWords(idea.title),
    body: contentWords([idea.title, ...idea.rubric].join(" ")),
    topics: idea.topics.map(reference.exactKey),
    prompts: idea.cards.map((c) => reference.exactKey(c.prompt)),
  }));
  const uses = new Map<string, number>();
  for (const { words } of target) for (const w of words) uses.set(w, (uses.get(w) ?? 0) + 1);
  return { target, uses };
}

/** Every candidate against every idea, without an index. */
function plainDuplicates(
  candidates: readonly DuplicateCandidateInput[],
  existing: readonly HealthIdeaInput[],
  excludeId?: string,
  max = 3,
  prepared = preparePlainExisting(existing),
): DuplicateCheckResult[] {
  const { target, uses } = prepared;
  return candidates.map((candidate, index) => {
    const title = reference.exactKey(candidate.title);
    const words = contentWords(candidate.title);
    const body = contentWords([candidate.title, ...(candidate.rubric ?? [])].join(" "));
    const topics = (candidate.topics ?? []).map(reference.exactKey);
    const prompts = (candidate.prompts ?? []).map(reference.exactKey).filter((p) => p.length >= 12);
    const distinct = new Set(candidate.links?.filter((l) => l.type !== "related").map((l) => l.ideaId));
    // A word in more than 40 titles says nothing, and at most 40 ideas are looked at closely.
    const useful = words.filter((w) => (uses.get(w) ?? 0) <= 40);
    const close = new Set(
      (words.length >= 3 ? target : [])
        .map((t, i) => ({ i, n: shared(useful, t.words) }))
        .filter(({ n }) => n >= 3)
        .sort((a, b) => b.n - a.n || a.i - b.i)
        .slice(0, 40)
        .map(({ i }) => i),
    );
    const sameTitle = target.flatMap((t, i) => (title.length >= 3 && t.title === title ? [i] : [])).slice(0, 40);
    const samePrompt = new Set(prompts.flatMap((p) => target.flatMap((t, i) => (t.prompts.includes(p) ? [i] : [])).slice(0, 40)));
    const matches = existing.flatMap(({ idea, status }, i) => {
      if (idea.id === excludeId) return [];
      const found = (kind: "exact_title" | "same_prompt" | "overlap", score: number) => [
        { i, match: { ideaId: idea.id, notebookId: idea.notebookId, title: idea.title, status, kind, score } },
      ];
      if (sameTitle.includes(i)) return found("exact_title", 1);
      if (samePrompt.has(i)) return found("same_prompt", 0.95);
      if (!close.has(i) || distinct.has(idea.id)) return [];
      if (excludeId && idea.links.some((l) => l.type === "contrast" && l.ideaId === excludeId)) return [];
      const t = target[i]!;
      const n = shared(useful, t.words);
      const titles = n / (words.length + t.words.length - n);
      const overlap = n / Math.min(words.length, t.words.length);
      if (titles >= 0.6) return found("overlap", Math.round(titles * 100) / 100);
      const bodies = jaccard(body, t.body);
      if (overlap < 0.75 || (bodies < 0.45 && !(titles >= 0.45 && topics.some((x) => x && t.topics.includes(x))))) return [];
      return found("overlap", Math.round(Math.max(titles, Math.min(0.89, (overlap + bodies) / 2)) * 100) / 100);
    });
    return { index, matches: matches.sort((a, b) => b.match.score - a.match.score || a.i - b.i).slice(0, max).map((m) => m.match) };
  });
}

describe("duplicates and card checks", () => {
  it("finds the same duplicates as comparing every pair", () => {
    let found = 0;
    for (let round = 0; round < 24; round += 1) {
      const rnd = random(100 + round);
      const ideas = world(rnd, 20 + rnd.int(280), round % 3 ? 8 + rnd.int(20) : 150);
      const candidates = Array.from({ length: 8 }, (): DuplicateCandidateInput => {
        const { idea } = rnd.pick(ideas);
        return {
          title: rnd.next() < 0.6 ? idea.title : sentence(rnd, 8),
          rubric: idea.rubric,
          topics: rnd.next() < 0.8 ? idea.topics : undefined,
          prompts: rnd.next() < 0.7 ? idea.cards.map((c) => c.prompt) : undefined,
          links: idea.links,
        };
      });
      const excludeIdeaId = `i${rnd.int(ideas.length)}`;
      const prepared = preparePlainExisting(ideas);
      const plain = plainDuplicates(candidates, ideas, undefined, 3, prepared);
      expect(findDuplicateMatches(candidates, ideas)).toEqual(plain);
      expect(findDuplicateMatches(candidates, ideas, { excludeIdeaId, maxMatchesPerIdea: 2 })).toEqual(
        plainDuplicates(candidates, ideas, excludeIdeaId, 2, prepared),
      );
      found += plain.reduce((sum, r) => sum + r.matches.length, 0);
    }
    expect(found).toBeGreaterThan(200);
  });

  it("relates the ideas of a notebook like comparing every pair", () => {
    const rnd = random(5);
    const ideas = world(rnd, 250, 25).filter((i) => i.status === "active");
    const { candidates } = analyzeNotebookHealth(ideas, [], new Date("2026-12-20T10:00:00.000Z"));
    const related = new Map(candidates.map((c) => [c.item.idea.id, [...c.sameTitleIds, ...c.overlapIds]]));
    const prepared = preparePlainExisting(ideas);
    for (const { idea } of ideas) {
      // Only an explicit contrast tells two ideas apart here.
      const links = idea.links.filter((l) => l.type === "contrast");
      const [plain] = plainDuplicates([{ ...idea, links, prompts: idea.cards.map((c) => c.prompt) }], ideas, idea.id, 3, prepared);
      const kinds = [...plain!.matches].sort((a, b) => Number(b.kind === "exact_title") - Number(a.kind === "exact_title"));
      expect(related.get(idea.id) ?? [], idea.title).toEqual(kinds.map((m) => m.ideaId));
    }
  });

  it("flags the same cards as the full warnings", () => {
    const rnd = random(21);
    let warned = 0;
    let spoiled = 0;
    for (const { idea } of world(rnd, 3_000, 200)) {
      const warns = proposalWarnings([idea]).length > 0;
      expect(hasIdeaWarnings(idea), JSON.stringify(idea)).toBe(warns);
      if (warns) warned += 1;
      // A recall card gives its answer away when the question contains it whole, whatever its length says.
      for (const card of idea.cards) {
        if (card.form !== "recall" || !card.answer || card.media.length > 0) continue;
        const answer = reference.normalizeText(card.answer);
        const short = answer.length >= 4 && answer.length <= 40 && answer.split(" ").length <= 4 && !STOPWORDS.has(answer);
        if (!short || !` ${reference.normalizeText(card.prompt)} `.includes(` ${answer} `)) continue;
        spoiled += 1;
        expect(hasPromptSpoiler(idea), JSON.stringify(card)).toBe(true);
      }
      expect(cardTextCheck(idea).promptKeys).toEqual([
        ...new Set(idea.cards.map((c) => reference.exactKey(c.prompt)).filter((key) => key.length >= 12)),
      ]);
    }
    expect(warned).toBeGreaterThan(300);
    expect(spoiled).toBeGreaterThan(20);
  });
});
