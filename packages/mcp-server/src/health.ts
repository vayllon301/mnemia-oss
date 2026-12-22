import type { Card, FailureReason, Form, Idea, IdeaStatus, Link, Review } from "@mnemia/format";
import { repeatedFirstMisses, type SchedulingState } from "@mnemia/scheduler";
import { hasIdeaWarnings, isBinaryChoicePrompt, svgRevealsAnswer, type ProposedCard, type ProposedIdea } from "./proposal.js";

/**
 * Pure, bounded notebook health and duplicate detection shared between the MCP
 * server, the cloud API and `motor.js` (zero Node or MCP SDK imports).
 *
 * Design rules:
 * - Conservative allowlist of explicit signals; abstain on uncertainty.
 * - Inverted token index with capped posting lists to avoid quadratic O(N^2) scans.
 * - Read-only suggestions only: never auto-merges or mutates ideas.
 */

export const HEALTH_SIGNALS = [
  "same-title",
  "possible-overlap",
  "prompt-spoiler",
  "unclear-card",
  "check-wording",
  "unmastered-prerequisite",
  "missing-prerequisite",
  "confusion-contrast",
  "repeated-miss",
  "recall-only",
] as const;

export type HealthSignal = (typeof HEALTH_SIGNALS)[number];

export interface HealthIdeaInput {
  idea: Idea;
  state: SchedulingState;
  status: IdeaStatus;
}

export interface DuplicateCandidateInput {
  title: string;
  rubric?: readonly string[] | undefined;
  topics?: readonly string[] | undefined;
  prompts?: readonly string[] | undefined;
  links?: readonly Link[] | undefined;
}

export type DuplicateMatchKind = "exact_title" | "same_prompt" | "overlap";

export interface DuplicateMatch {
  ideaId: string;
  notebookId: string;
  title: string;
  status: IdeaStatus;
  kind: DuplicateMatchKind;
  score: number;
}

export interface DuplicateCheckResult {
  index: number;
  matches: DuplicateMatch[];
}

export interface RecentMissSummary {
  count: number;
  last: string;
  reasons?: Partial<Record<FailureReason, number>>;
}

export interface HealthCandidate {
  item: HealthIdeaInput;
  signals: HealthSignal[];
  sameTitleIds: string[];
  overlapIds: string[];
  relatedIds: string[];
  recentMisses?: RecentMissSummary;
  priority: number;
}

export interface NotebookSuggestion {
  ideaId: string;
  title: string;
  phase: SchedulingState["phase"];
  forms: Form[];
  signals: HealthSignal[];
  relatedIds?: string[];
  recentMisses?: RecentMissSummary;
}

/** What the analysis takes from the text of the cards, computed idea by idea so the cards need not stay in memory. */
export interface CardTextCheck {
  spoiler: boolean;
  wording: boolean;
  promptKeys: readonly string[];
}

export interface AnalyzeHealthOptions {
  /** `cardTextCheck` of each active idea, by id. Without it, `ideas` must carry their whole cards. */
  cardChecks?: ReadonlyMap<string, CardTextCheck> | undefined;
  /** Returns only this many candidates, the first ones; `flagged` still counts them all. */
  keep?: number | undefined;
  timeZone?: string | null | undefined;
  /** Optional status/state for linked prerequisite ideas outside `ideas` (e.g. another notebook). */
  externalStates?: ReadonlyMap<string, Pick<HealthIdeaInput, "status" | "state">>;
}

const MAX_POSTINGS_PER_TOKEN = 40;
const MAX_CANDIDATES_PER_ITEM = 40;
const MAX_MATCHES_PER_ITEM = 3;
const MAX_INDEXED_IDEAS = 2_000;
const MIN_OVERLAP_TOKENS = 3;
const MIN_EXACT_TITLE_LEN = 3;
const MIN_EXACT_PROMPT_LEN = 12;

const STOPWORDS = new Set([
  // English
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her", "was", "one", "our", "out",
  "has", "his", "how", "its", "may", "new", "now", "old", "see", "two", "way", "who", "did", "get", "use",
  "that", "this", "with", "from", "into", "when", "where", "what", "which", "have", "does", "they", "them",
  "their", "than", "then", "only", "also", "more", "most", "some", "such", "about", "after", "before", "being",
  "between", "both", "each", "other", "over", "same", "should", "through", "under", "very", "while", "why",
  // Spanish
  "los", "las", "una", "uno", "del", "con", "por", "que", "para", "como", "porque", "cuando", "donde", "sobre",
  "entre", "desde", "hasta", "esta", "este", "esto", "esos", "esas", "unos", "unas", "pero", "sino", "solo",
  "mas", "menos", "muy", "cada", "todo", "toda", "todos", "todas", "son", "ser", "esta", "hay", "sin", "sus",
  "cual", "quien", "tiene", "hacer", "puede", "pueden",
  // Portuguese
  "dos", "das", "uma", "uns", "umas", "com", "por", "para", "como", "porque", "quando", "onde", "sobre", "entre",
  "desde", "ate", "esta", "este", "isto", "esse", "essa", "mas", "mais", "menos", "muito", "cada", "todo", "toda",
  "todos", "todas", "sao", "ser", "tem", "sem", "seus", "suas", "qual", "quem", "pode", "podem",
  // French
  "les", "des", "une", "pour", "avec", "dans", "sur", "sous", "entre", "vers", "chez", "sans", "mais", "plus",
  "moins", "tres", "chaque", "tout", "toute", "tous", "toutes", "sont", "etre", "est", "qui", "que", "quoi",
  "quand", "comment", "pourquoi", "cette", "ces", "son", "ses", "leur", "leurs", "peut", "peuvent",
  // German
  "der", "die", "das", "den", "dem", "des", "ein", "eine", "einen", "einem", "einer", "und", "oder", "aber",
  "nicht", "mit", "von", "aus", "bei", "nach", "vor", "uber", "unter", "durch", "fur", "ohne", "wenn", "weil",
  "wie", "was", "wer", "warum", "sind", "ist", "war", "kann", "konnen", "wird", "werden", "auch", "noch", "nur",
]);

function normalizeText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, " ")
    .trim();
}

function exactKey(text: string): string {
  // Not `replace`: V8 keeps its result as a chain of pieces, some 3 KB per key, and health checks hold one for every card.
  return text.trim().normalize("NFC").toLowerCase().split(/\s+/).join(" ");
}

function contentTokens(text: string): string[] {
  const norm = normalizeText(text);
  if (!norm) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of norm.split(" ")) {
    if (raw.length < 3 || STOPWORDS.has(raw)) continue;
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

function setOverlap(a: readonly string[], bSet: ReadonlySet<string>): number {
  let shared = 0;
  for (const t of a) if (bSet.has(t)) shared += 1;
  return shared;
}

function jaccard(shared: number, sizeA: number, sizeB: number): number {
  const union = sizeA + sizeB - shared;
  return union <= 0 ? 0 : shared / union;
}

interface IndexedIdea {
  index: number;
  ideaId: string;
  notebookId: string;
  title: string;
  status: IdeaStatus;
  exactTitle: string;
  titleTokens: string[];
  bodyTokens: string[];
  bodyTokenSet: Set<string>;
  topicSet: Set<string>;
  promptKeys: Set<string>;
  contrastIds: Set<string>;
}

interface IdeaSearchIndex {
  items: IndexedIdea[];
  byExactTitle: Map<string, number[]>;
  byExactPrompt: Map<string, number[]>;
  byToken: Map<string, number[]>;
}

const exactPromptKeys = (idea: Pick<Idea, "cards">): string[] => [
  ...new Set(idea.cards.map((card) => exactKey(card.prompt)).filter((key) => key.length >= MIN_EXACT_PROMPT_LEN)),
];

export const cardTextCheck = (idea: Idea): CardTextCheck => ({
  spoiler: hasPromptSpoiler(idea),
  wording: hasIdeaWarnings(idea),
  promptKeys: exactPromptKeys(idea),
});

function buildIndexedIdea(item: HealthIdeaInput, index: number, checks?: AnalyzeHealthOptions["cardChecks"]): IndexedIdea {
  const { idea, status } = item;
  const titleTokens = contentTokens(idea.title);
  const bodyTokens = contentTokens([idea.title, ...idea.rubric].join(" "));
  const promptKeys = new Set(checks?.get(idea.id)?.promptKeys ?? exactPromptKeys(idea));
  const contrastIds = new Set<string>();
  for (const link of idea.links) {
    if (link.type === "contrast") contrastIds.add(link.ideaId);
  }
  return {
    index,
    ideaId: idea.id,
    notebookId: idea.notebookId,
    title: idea.title,
    status,
    exactTitle: exactKey(idea.title),
    titleTokens,
    bodyTokens,
    bodyTokenSet: new Set(bodyTokens),
    topicSet: new Set(idea.topics.map((t) => exactKey(t)).filter(Boolean)),
    promptKeys,
    contrastIds,
  };
}

function buildSearchIndex(existing: readonly HealthIdeaInput[], checks?: AnalyzeHealthOptions["cardChecks"]): IdeaSearchIndex {
  const capped = existing.length > MAX_INDEXED_IDEAS ? existing.slice(0, MAX_INDEXED_IDEAS) : existing;
  const items = capped.map((item, idx) => buildIndexedIdea(item, idx, checks));
  const byExactTitle = new Map<string, number[]>();
  const byExactPrompt = new Map<string, number[]>();
  const rawByToken = new Map<string, number[]>();

  for (const entry of items) {
    if (entry.exactTitle.length >= MIN_EXACT_TITLE_LEN) {
      const list = byExactTitle.get(entry.exactTitle);
      if (list) {
        if (list.length < MAX_POSTINGS_PER_TOKEN) list.push(entry.index);
      } else byExactTitle.set(entry.exactTitle, [entry.index]);
    }
    for (const pKey of entry.promptKeys) {
      const list = byExactPrompt.get(pKey);
      if (list) {
        if (list.length < MAX_POSTINGS_PER_TOKEN) list.push(entry.index);
      } else byExactPrompt.set(pKey, [entry.index]);
    }
    for (const token of entry.titleTokens) {
      const list = rawByToken.get(token);
      if (list) list.push(entry.index);
      else rawByToken.set(token, [entry.index]);
    }
  }

  // Drop ubiquitous tokens whose postings list exceeds the bound so candidate lookup stays O(1) amortized.
  const byToken = new Map<string, number[]>();
  for (const [token, postings] of rawByToken) {
    if (postings.length <= MAX_POSTINGS_PER_TOKEN) byToken.set(token, postings);
  }

  return { items, byExactTitle, byExactPrompt, byToken };
}

interface CandidateQuery {
  exactTitle: string;
  titleTokens: string[];
  bodyTokens: string[];
  topicSet: Set<string>;
  promptKeys: string[];
  excludeId?: string | undefined;
  skipOverlapWith?: ReadonlySet<string> | undefined;
}

function queryIndex(index: IdeaSearchIndex, query: CandidateQuery, maxMatches = MAX_MATCHES_PER_ITEM): DuplicateMatch[] {
  const bestByIdx = new Map<number, { kind: DuplicateMatchKind; score: number }>();
  const record = (idx: number, kind: DuplicateMatchKind, score: number) => {
    const prev = bestByIdx.get(idx);
    if (!prev || score > prev.score) bestByIdx.set(idx, { kind, score });
  };

  if (query.exactTitle.length >= MIN_EXACT_TITLE_LEN) {
    for (const idx of index.byExactTitle.get(query.exactTitle) ?? []) {
      const target = index.items[idx]!;
      if (query.excludeId !== undefined && target.ideaId === query.excludeId) continue;
      record(idx, "exact_title", 1);
    }
  }

  for (const pKey of query.promptKeys) {
    if (pKey.length < MIN_EXACT_PROMPT_LEN) continue;
    for (const idx of index.byExactPrompt.get(pKey) ?? []) {
      const target = index.items[idx]!;
      if (query.excludeId !== undefined && target.ideaId === query.excludeId) continue;
      record(idx, "same_prompt", 0.95);
    }
  }

  // Conservative token overlap: abstain unless both titles have >= MIN_OVERLAP_TOKENS distinctive tokens.
  if (query.titleTokens.length >= MIN_OVERLAP_TOKENS) {
    const sharedCounts = new Map<number, number>();
    for (const token of query.titleTokens) {
      const postings = index.byToken.get(token);
      if (!postings) continue;
      for (const idx of postings) {
        sharedCounts.set(idx, (sharedCounts.get(idx) ?? 0) + 1);
      }
    }

    const candidates = [...sharedCounts.entries()]
      .filter(([, shared]) => shared >= MIN_OVERLAP_TOKENS)
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, MAX_CANDIDATES_PER_ITEM);

    for (const [idx, sharedTitle] of candidates) {
      if (bestByIdx.has(idx)) continue;
      const target = index.items[idx]!;
      if (query.excludeId !== undefined && target.ideaId === query.excludeId) continue;
      if (query.skipOverlapWith?.has(target.ideaId) || (query.excludeId && target.contrastIds.has(query.excludeId))) {
        continue;
      }
      const minLen = Math.min(query.titleTokens.length, target.titleTokens.length);
      if (minLen < MIN_OVERLAP_TOKENS) continue;
      const titleJaccard = jaccard(sharedTitle, query.titleTokens.length, target.titleTokens.length);
      const titleOverlap = sharedTitle / minLen;

      let matched = titleJaccard >= 0.6;
      let score = titleJaccard;

      if (!matched && titleOverlap >= 0.75) {
        const sharedBody = setOverlap(query.bodyTokens, target.bodyTokenSet);
        const bodyJaccard = jaccard(sharedBody, query.bodyTokens.length, target.bodyTokens.length);
        let sharedTopic = false;
        for (const topic of query.topicSet) {
          if (target.topicSet.has(topic)) {
            sharedTopic = true;
            break;
          }
        }
        if (bodyJaccard >= 0.45 || (sharedTopic && titleJaccard >= 0.45)) {
          matched = true;
          score = Math.max(titleJaccard, Math.min(0.89, (titleOverlap + bodyJaccard) / 2));
        }
      }

      if (matched) {
        record(idx, "overlap", Math.round(score * 100) / 100);
      }
    }
  }

  return [...bestByIdx.entries()]
    .sort((a, b) => b[1].score - a[1].score || a[0] - b[0])
    .slice(0, maxMatches)
    .map(([idx, { kind, score }]) => {
      const target = index.items[idx]!;
      return {
        ideaId: target.ideaId,
        notebookId: target.notebookId,
        title: target.title,
        status: target.status,
        kind,
        score,
      };
    });
}

export interface DuplicateSearch {
  add(existing: HealthIdeaInput): void;
  results(): DuplicateCheckResult[];
}

/**
 * Finds conservative duplicate/overlap matches for candidate ideas against existing ideas
 * using a bounded inverted index (never quadratic). Abstains when signals are weak.
 * Existing ideas arrive one by one and only one block of them stays in memory.
 */
export function duplicateSearch(
  candidates: readonly DuplicateCandidateInput[],
  options: { excludeIdeaId?: string; maxMatchesPerIdea?: number } = {},
): DuplicateSearch {
  const { excludeIdeaId, maxMatchesPerIdea = MAX_MATCHES_PER_ITEM } = options;
  const queries = candidates.map((cand) => {
    const titleTokens = contentTokens(cand.title);
    const bodyTokens = contentTokens([cand.title, ...(cand.rubric ?? [])].join(" "));
    const promptKeys = (cand.prompts ?? []).map(exactKey).filter((p) => p.length >= MIN_EXACT_PROMPT_LEN);
    const topicSet = new Set((cand.topics ?? []).map(exactKey).filter(Boolean));
    // An explicit distinction resolves lexical overlap, never an identical title or prompt.
    const skipOverlapWith = new Set(cand.links?.filter(l => l.type === "contrast" || l.type === "prerequisite").map(l => l.ideaId));
    return { exactTitle: exactKey(cand.title), titleTokens, bodyTokens, topicSet, promptKeys, excludeId: excludeIdeaId, skipOverlapWith };
  });
  const results: DuplicateCheckResult[] = candidates.map((_, index) => ({ index, matches: [] }));
  // Keep the index bounded without silently missing recently added ideas in large notebooks.
  let block: HealthIdeaInput[] = [];
  const flush = () => {
    if (block.length === 0) return;
    const index = buildSearchIndex(block);
    block = [];
    for (const result of results) {
      result.matches.push(...queryIndex(index, queries[result.index]!, maxMatchesPerIdea));
      result.matches.sort((a, b) => b.score - a.score);
      result.matches = result.matches.slice(0, maxMatchesPerIdea);
    }
  };
  return {
    add(existing) {
      if (candidates.length === 0) return;
      block.push(existing);
      if (block.length === MAX_INDEXED_IDEAS) flush();
    },
    results() {
      flush();
      return results;
    },
  };
}

/** `duplicateSearch` over ideas that are already loaded. */
export function findDuplicateMatches(
  candidates: readonly DuplicateCandidateInput[],
  existing: Iterable<HealthIdeaInput>,
  options: { excludeIdeaId?: string; maxMatchesPerIdea?: number } = {},
): DuplicateCheckResult[] {
  const search = duplicateSearch(candidates, options);
  for (const item of existing) search.add(item);
  return search.results();
}

type ProposedForDuplicates = ProposedIdea & Pick<DuplicateCandidateInput, "topics" | "links">;

/** The search behind the `add_ideas` warnings; its results go to `duplicateResultWarnings`. */
export const proposalDuplicateSearch = (proposed: readonly ProposedForDuplicates[]): DuplicateSearch =>
  duplicateSearch(
    proposed.map((idea) => ({
      title: idea.title,
      rubric: idea.rubric,
      topics: idea.topics,
      links: idea.links,
      prompts: idea.cards.map((c) => c.prompt),
    })),
    { maxMatchesPerIdea: 2 },
  );

/**
 * Duplicate and overlap warnings for MCP `add_ideas`, including matching IDs and
 * enrichment guidance so the AI can enrich existing ideas via `add_cards` / `update_idea`
 * (preserving progress) instead of creating duplicates.
 */
export function duplicateProposalWarnings(
  proposed: readonly ProposedForDuplicates[],
  existing: Iterable<HealthIdeaInput>,
): string[] {
  const search = proposalDuplicateSearch(proposed);
  for (const item of existing) search.add(item);
  return duplicateResultWarnings(proposed, search.results());
}

/** `duplicateProposalWarnings` for a search that is already done. */
export function duplicateResultWarnings(
  proposed: readonly ProposedForDuplicates[],
  results: readonly DuplicateCheckResult[],
): string[] {
  if (proposed.length === 0) return [];
  const warnings: string[] = [];

  for (const { index, matches } of results) {
    if (matches.length === 0) continue;
    const idea = proposed[index]!;
    const where = `Idea ${index + 1} ("${idea.title}")`;
    const summary = matches.map((m) => `${m.ideaId} ("${m.title}" [${m.status}])`).join(", ");
    warnings.push(
      `${where}: closely overlaps existing idea ${summary}. ` +
        "To enrich an existing idea while preserving its progress, inspect it with get_ideas and use add_cards or update_idea after approval (or link them as \"contrast\" if distinct). " +
        "If this is intentionally a separate idea, resubmit with `warningsReviewed: true`.",
    );
  }

  // Also catch obvious duplicates within the same proposed batch (small bounded batch <= 100).
  const batchSeen = new Map<string, number>();
  for (let i = 0; i < proposed.length; i += 1) {
    const key = exactKey(proposed[i]!.title);
    if (key.length < MIN_EXACT_TITLE_LEN) continue;
    const prev = batchSeen.get(key);
    if (prev !== undefined) {
      warnings.push(
        `Idea ${i + 1} ("${proposed[i]!.title}"): repeats an earlier title in the same proposal. ` +
          "Combine complementary questions as multiple cards on one idea instead of creating duplicate ideas.",
      );
    } else {
      batchSeen.set(key, i);
    }
  }

  return warnings;
}

function promptsOverlapClosely(aPrompt: string, bPrompt: string): boolean {
  const keyA = exactKey(aPrompt);
  const keyB = exactKey(bPrompt);
  if (keyA === keyB) return true;
  const tokA = contentTokens(aPrompt);
  const tokB = contentTokens(bPrompt);
  if (tokA.length < 4 || tokB.length < 4) return false;
  const setB = new Set(tokB);
  const shared = setOverlap(tokA, setB);
  return jaccard(shared, tokA.length, tokB.length) >= 0.8;
}

/**
 * Checks proposed cards in MCP `add_cards` for prompts that repeat an existing card
 * on the same idea or another card in the same batch.
 */
export function repeatedPromptWarnings(
  ideaId: string,
  newCards: readonly ProposedCard[],
  existingCards: readonly Pick<Card, "id" | "prompt">[],
): string[] {
  const warnings: string[] = [];
  newCards.forEach((card, i) => {
    const label = `Idea ${ideaId}, card ${i + 1}`;
    const existingMatch = existingCards.find((ex) => promptsOverlapClosely(card.prompt, ex.prompt));
    if (existingMatch) {
      warnings.push(
        `${label}: the prompt repeats existing card ${existingMatch.id} ("${existingMatch.prompt}"). ` +
          "Test a different angle or form instead, or resubmit with `warningsReviewed: true` if intentional.",
      );
      return;
    }
    for (let prev = 0; prev < i; prev += 1) {
      if (promptsOverlapClosely(card.prompt, newCards[prev]!.prompt)) {
        warnings.push(
          `${label}: the prompt repeats card ${prev + 1} in the same batch. ` +
            "Ask from a distinct angle or remove the duplicate card.",
        );
        break;
      }
    }
  });
  return warnings;
}

/**
 * Conservative prompt-spoiler check: catches alt-text spoilers, binary-choice giveaways,
 * and recall cards whose entire short answer appears verbatim inside the prompt.
 */
export function hasPromptSpoiler(idea: Pick<Idea, "cards">): boolean {
  for (const card of idea.cards) {
    if (!card.answer) continue;
    if (card.media?.some((m) => m.alt && svgRevealsAnswer(m.alt, card.answer!))) return true;
    if (isBinaryChoicePrompt(card.prompt, card.answer)) return true;
    if (card.form === "recall") {
      const trimmedAns = card.answer.trim();
      const normAns = normalizeText(trimmedAns);
      if (!normAns || STOPWORDS.has(normAns)) continue;
      const ansWords = normAns.split(" ");
      const isShortAcronymOrFormula = normAns.length >= 2 && normAns.length <= 4 && (/^[A-Z]{2,4}$/.test(trimmedAns) || /\d/.test(trimmedAns));
      if ((normAns.length >= 4 && normAns.length <= 40 && ansWords.length <= 4) || isShortAcronymOrFormula) {
        const normPrompt = normalizeText(card.prompt);
        if (normPrompt && ` ${normPrompt} `.includes(` ${normAns} `)) return true;
      }
    }
  }
  return false;
}

const SIGNAL_WEIGHT: Record<HealthSignal, number> = {
  "unclear-card": 5,
  "prompt-spoiler": 5,
  "same-title": 4,
  "possible-overlap": 4,
  "unmastered-prerequisite": 4,
  "confusion-contrast": 4,
  "missing-prerequisite": 3,
  "check-wording": 3,
  "repeated-miss": 2,
  "recall-only": 1,
};

/**
 * Pure bounded health analysis over active ideas and recent 30-day reviews.
 * Shared by MCP `get_learning_context` (`goal: "health"`) and API `GET /v1/notebooks/:id/suggestions`.
 */
export function analyzeNotebookHealth(
  ideas: readonly HealthIdeaInput[],
  reviews: readonly Review[],
  now: Date,
  options: AnalyzeHealthOptions = {},
): { activeCount: number; flagged: number; candidates: HealthCandidate[] } {
  const active = ideas.filter((i) => i.status === "active");
  const activeById = new Map(active.map((i) => [i.idea.id, i]));
  const nowMs = now.getTime();
  const since = nowMs - 30 * 86_400_000;

  const misses = new Map<
    string,
    { count: number; last: string; lastMs: number; reasons: Map<FailureReason, number> }
  >();
  for (const r of reviews) {
    if (r.grade !== "again") continue;
    const t = Date.parse(r.reviewedAt);
    if (!Number.isFinite(t) || t < since || t > nowMs) continue;
    let entry = misses.get(r.ideaId);
    if (!entry) {
      entry = { count: 0, last: r.reviewedAt, lastMs: t, reasons: new Map() };
      misses.set(r.ideaId, entry);
    }
    entry.count += 1;
    if (t >= entry.lastMs) {
      entry.last = r.reviewedAt;
      entry.lastMs = t;
    }
    if (r.failureReason) {
      entry.reasons.set(r.failureReason, (entry.reasons.get(r.failureReason) ?? 0) + 1);
    }
  }

  const recurring = options.timeZone && [...misses.values()].some(m => m.reasons.has("did_not_understand"))
    ? repeatedFirstMisses(activeById, reviews, now, options.timeZone)
    : undefined;
  const index = buildSearchIndex(active, options.cardChecks);
  const byTopic = new Map<string, string[]>();
  for (const entry of index.items) {
    for (const topic of entry.topicSet) {
      const list = byTopic.get(topic);
      if (list) {
        if (list.length < MAX_POSTINGS_PER_TOKEN) list.push(entry.ideaId);
      } else {
        byTopic.set(topic, [entry.ideaId]);
      }
    }
  }

  const candidates: HealthCandidate[] = [];
  const keep = options.keep ?? Infinity;
  let flagged = 0;
  // The sort is stable, so dropping the tail early leaves the same first candidates.
  const trim = () => {
    candidates.sort((a, b) => b.priority - a.priority || b.signals.length - a.signals.length);
    if (candidates.length > keep) candidates.length = keep;
  };
  for (let idx = 0; idx < active.length; idx += 1) {
    const item = active[idx]!;
    const { idea } = item;
    const indexed = idx < index.items.length ? index.items[idx]! : buildIndexedIdea(item, idx, options.cardChecks);
    const miss = misses.get(idea.id);
    const missCount = miss?.count ?? 0;
    const repeatedMiss = missCount >= 2;
    const unclearCount = miss?.reasons.get("unclear_card") ?? 0;
    const confusedCount = miss?.reasons.get("confused") ?? 0;
    const didNotUnderstandCount = miss?.reasons.get("did_not_understand") ?? 0;

    const matches = queryIndex(
      index,
      {
        exactTitle: indexed.exactTitle,
        titleTokens: indexed.titleTokens,
        bodyTokens: indexed.bodyTokens,
        topicSet: indexed.topicSet,
        promptKeys: [...indexed.promptKeys],
        excludeId: idea.id,
        skipOverlapWith: indexed.contrastIds,
      },
      MAX_MATCHES_PER_ITEM,
    );
    const sameTitleIds = matches.filter((m) => m.kind === "exact_title").map((m) => m.ideaId);
    const overlapIds = matches.filter((m) => m.kind !== "exact_title").map((m) => m.ideaId);

    const prereqLinks = idea.links.filter((l) => l.type === "prerequisite");
    const unmasteredPrereqIds: string[] = [];
    if (repeatedMiss || didNotUnderstandCount > 0) {
      for (const l of prereqLinks) {
        const target = activeById.get(l.ideaId) ?? options.externalStates?.get(l.ideaId);
        if (target && target.status === "active" && target.state.phase !== "review") {
          unmasteredPrereqIds.push(l.ideaId);
        }
      }
    }
    const missingPrereq =
      prereqLinks.length === 0 && didNotUnderstandCount > 0 && recurring?.has(idea.id);

    const check = options.cardChecks?.get(idea.id);
    const spoiler = check ? check.spoiler : hasPromptSpoiler(idea);
    const wording = check ? check.wording : hasIdeaWarnings(idea);
    const recallOnly = idea.cards.every((c) => c.form === "recall");

    const signals: HealthSignal[] = [];
    if (sameTitleIds.length > 0) signals.push("same-title");
    if (overlapIds.length > 0) signals.push("possible-overlap");
    if (spoiler) signals.push("prompt-spoiler");
    if (unclearCount > 0) signals.push("unclear-card");
    if (repeatedMiss) signals.push("repeated-miss");
    if (unmasteredPrereqIds.length > 0) signals.push("unmastered-prerequisite");
    if (missingPrereq) signals.push("missing-prerequisite");
    if (confusedCount > 0) signals.push("confusion-contrast");
    if (wording) signals.push("check-wording");
    if (recallOnly) signals.push("recall-only");

    if (signals.length === 0) continue;

    const relatedSet = new Set<string>();
    for (const id of sameTitleIds) relatedSet.add(id);
    for (const id of overlapIds) relatedSet.add(id);
    for (const id of unmasteredPrereqIds) relatedSet.add(id);
    if (confusedCount > 0) {
      for (const id of indexed.contrastIds) {
        if (activeById.has(id)) relatedSet.add(id);
      }
      if (indexed.contrastIds.size === 0) {
        for (const topic of indexed.topicSet) {
          for (const peerId of byTopic.get(topic) ?? []) {
            if (peerId !== idea.id) relatedSet.add(peerId);
            if (relatedSet.size >= MAX_MATCHES_PER_ITEM) break;
          }
          if (relatedSet.size >= MAX_MATCHES_PER_ITEM) break;
        }
      }
    }
    const relatedIds = [...relatedSet].slice(0, MAX_MATCHES_PER_ITEM);

    let recentMisses: RecentMissSummary | undefined;
    if (miss) {
      const reasonsObj: Partial<Record<FailureReason, number>> = {};
      for (const [k, v] of miss.reasons) reasonsObj[k] = v;
      recentMisses = {
        count: miss.count,
        last: miss.last,
        ...(miss.reasons.size > 0 ? { reasons: reasonsObj } : {}),
      };
    }

    let priority = 0;
    for (const s of signals) priority += SIGNAL_WEIGHT[s];

    flagged += 1;
    candidates.push({
      item,
      signals,
      sameTitleIds,
      overlapIds,
      relatedIds,
      ...(recentMisses ? { recentMisses } : {}),
      priority,
    });
    if (candidates.length >= 2 * keep + 100) trim();
  }

  trim();
  return { activeCount: active.length, flagged, candidates };
}

/** Formats read-only notebook suggestions for `GET /v1/notebooks/:id/suggestions`. */
export function notebookSuggestions(
  ideas: readonly HealthIdeaInput[],
  reviews: readonly Review[],
  now: Date,
  options: AnalyzeHealthOptions & { limit?: number } = {},
): { active: number; suggestions: NotebookSuggestion[] } {
  const { limit = 20, ...healthOpts } = options;
  const { activeCount, candidates } = analyzeNotebookHealth(ideas, reviews, now, { ...healthOpts, keep: Math.max(0, limit) });
  const suggestions: NotebookSuggestion[] = candidates.map((c) => ({
    ideaId: c.item.idea.id,
    title: c.item.idea.title,
    phase: c.item.state.phase,
    forms: [...new Set(c.item.idea.cards.map((card) => card.form))],
    signals: c.signals,
    ...(c.relatedIds.length > 0 ? { relatedIds: c.relatedIds } : {}),
    ...(c.recentMisses ? { recentMisses: c.recentMisses } : {}),
  }));
  return { active: activeCount, suggestions };
}
