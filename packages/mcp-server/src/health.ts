import type { Card, FailureReason, Form, Idea, IdeaStatus, Link, Review } from "@mnemia/format";
import { repeatedFirstMisses, type SchedulingState } from "@mnemia/scheduler";
import { hasIdeaWarnings, isBinaryChoicePrompt, svgRevealsAnswer, type ProposedCard, type ProposedIdea } from "./proposal.js";
import { runSteps, type Steps } from "./steps.js";
import type { CardFlag } from "./store.js";
import { exactKey, hasMoreWordsThan, normalizeText } from "./text.js";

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
  "flagged-card",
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

export type HealthFlag = Pick<CardFlag, "cardId" | "note">;

export interface HealthCandidate {
  item: HealthIdeaInput;
  signals: HealthSignal[];
  sameTitleIds: string[];
  overlapIds: string[];
  relatedIds: string[];
  recentMisses?: RecentMissSummary;
  flags?: HealthFlag[];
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
  /** The flagged questions, with what the person said is wrong. */
  flags?: HealthFlag[];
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
  /** Questions the person flagged as having a problem. */
  flags?: readonly CardFlag[] | undefined;
  /** Optional status/state for linked prerequisite ideas outside `ideas` (e.g. another notebook). */
  externalStates?: ReadonlyMap<string, Pick<HealthIdeaInput, "status" | "state">> | undefined;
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

const NO_IDS: ReadonlySet<string> = new Set();

/** What an overlap check needs beyond the titles. Few pairs get that far, so it is worked out on first use. */
class IdeaBody {
  #tokens: string[] | undefined;
  #tokenSet: Set<string> | undefined;
  #topicSet: Set<string> | undefined;
  constructor(
    private readonly title: string,
    private readonly rubric: readonly string[],
    private readonly topics: readonly string[],
  ) {}
  get tokens(): string[] {
    return (this.#tokens ??= contentTokens([this.title, ...this.rubric].join(" ")));
  }
  get tokenSet(): ReadonlySet<string> {
    return (this.#tokenSet ??= new Set(this.tokens));
  }
  get topicSet(): ReadonlySet<string> {
    return (this.#topicSet ??= new Set(this.topics.map(exactKey).filter(Boolean)));
  }
}

interface IndexedIdea {
  ideaId: string;
  notebookId: string;
  title: string;
  status: IdeaStatus;
  exactTitle: string;
  titleTokens: string[];
  body: IdeaBody;
  promptKeys: readonly string[];
  contrastIds: ReadonlySet<string>;
}

const exactPromptKeys = (idea: Pick<Idea, "cards">): string[] => [
  ...new Set(idea.cards.map((card) => exactKey(card.prompt)).filter((key) => key.length >= MIN_EXACT_PROMPT_LEN)),
];

export const cardTextCheck = (idea: Idea): CardTextCheck => ({
  spoiler: hasPromptSpoiler(idea),
  wording: hasIdeaWarnings(idea),
  promptKeys: exactPromptKeys(idea),
});

function contrastIdsOf(links: readonly Link[]): ReadonlySet<string> {
  if (!links.some((l) => l.type === "contrast")) return NO_IDS;
  return new Set(links.filter((l) => l.type === "contrast").map((l) => l.ideaId));
}

function indexedIdea(
  { idea, status }: HealthIdeaInput,
  exactTitle: string,
  titleTokens: string[],
  promptKeys: readonly string[],
): IndexedIdea {
  return {
    ideaId: idea.id,
    notebookId: idea.notebookId,
    title: idea.title,
    status,
    exactTitle,
    titleTokens,
    body: new IdeaBody(idea.title, idea.rubric, idea.topics),
    promptKeys,
    contrastIds: contrastIdsOf(idea.links),
  };
}

const addPosting = (postings: Map<string, number[]>, key: string, index: number, max: number): void => {
  const list = postings.get(key);
  if (!list) postings.set(key, [index]);
  else if (list.length < max) list.push(index);
};

interface CandidateQuery {
  exactTitle: string;
  titleTokens: readonly string[];
  body: IdeaBody;
  promptKeys: readonly string[];
  excludeId?: string | undefined;
  skipOverlapWith?: ReadonlySet<string> | undefined;
}

/** Inverted index over at most `MAX_INDEXED_IDEAS` ideas. */
class IdeaSearchIndex {
  readonly #items: IndexedIdea[] = [];
  readonly #byExactTitle = new Map<string, number[]>();
  readonly #byExactPrompt = new Map<string, number[]>();
  /** One posting more than the bound tells ubiquitous tokens, which are ignored so a lookup stays O(1) amortized. */
  readonly #byToken = new Map<string, number[]>();
  /** Shared title tokens with each item in the current query; all zero between queries. */
  readonly #shared = new Uint16Array(MAX_INDEXED_IDEAS);

  /** `tokens` are the title tokens to index: all of them unless the queries are already known. */
  add(entry: IndexedIdea, tokens: readonly string[] = entry.titleTokens): void {
    const index = this.#items.push(entry) - 1;
    if (entry.exactTitle.length >= MIN_EXACT_TITLE_LEN) {
      addPosting(this.#byExactTitle, entry.exactTitle, index, MAX_POSTINGS_PER_TOKEN);
    }
    for (const key of entry.promptKeys) addPosting(this.#byExactPrompt, key, index, MAX_POSTINGS_PER_TOKEN);
    for (const token of tokens) addPosting(this.#byToken, token, index, MAX_POSTINGS_PER_TOKEN + 1);
  }

  /** Items sharing at least `MIN_OVERLAP_TOKENS` title tokens with the query, at most `MAX_CANDIDATES_PER_ITEM`. */
  #overlapCandidates(titleTokens: readonly string[]): [index: number, shared: number][] {
    const touched: number[] = [];
    for (const token of titleTokens) {
      const postings = this.#byToken.get(token);
      if (!postings || postings.length > MAX_POSTINGS_PER_TOKEN) continue;
      for (const index of postings) if (this.#shared[index]!++ === 0) touched.push(index);
    }
    const candidates: [number, number][] = [];
    for (const index of touched) {
      const shared = this.#shared[index]!;
      this.#shared[index] = 0;
      if (shared >= MIN_OVERLAP_TOKENS) candidates.push([index, shared]);
    }
    if (candidates.length <= MAX_CANDIDATES_PER_ITEM) return candidates;
    return candidates.sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, MAX_CANDIDATES_PER_ITEM);
  }

  query(query: CandidateQuery, maxMatches = MAX_MATCHES_PER_ITEM): DuplicateMatch[] {
    const items = this.#items;
    const bestByIdx = new Map<number, { kind: DuplicateMatchKind; score: number }>();
    const isSelf = (target: IndexedIdea) => query.excludeId !== undefined && target.ideaId === query.excludeId;

    if (query.exactTitle.length >= MIN_EXACT_TITLE_LEN) {
      for (const idx of this.#byExactTitle.get(query.exactTitle) ?? []) {
        if (!isSelf(items[idx]!)) bestByIdx.set(idx, { kind: "exact_title", score: 1 });
      }
    }

    for (const pKey of query.promptKeys) {
      for (const idx of this.#byExactPrompt.get(pKey) ?? []) {
        if (!bestByIdx.has(idx) && !isSelf(items[idx]!)) bestByIdx.set(idx, { kind: "same_prompt", score: 0.95 });
      }
    }

    // Conservative token overlap: abstain unless both titles have >= MIN_OVERLAP_TOKENS distinctive tokens.
    if (query.titleTokens.length >= MIN_OVERLAP_TOKENS) {
      for (const [idx, sharedTitle] of this.#overlapCandidates(query.titleTokens)) {
        if (bestByIdx.has(idx)) continue;
        const target = items[idx]!;
        if (isSelf(target)) continue;
        if (query.skipOverlapWith?.has(target.ideaId) || (query.excludeId && target.contrastIds.has(query.excludeId))) {
          continue;
        }
        const minLen = Math.min(query.titleTokens.length, target.titleTokens.length);
        const titleJaccard = jaccard(sharedTitle, query.titleTokens.length, target.titleTokens.length);
        const titleOverlap = sharedTitle / minLen;

        let matched = titleJaccard >= 0.6;
        let score = titleJaccard;

        if (!matched && titleOverlap >= 0.75) {
          const sharedBody = setOverlap(query.body.tokens, target.body.tokenSet);
          const bodyJaccard = jaccard(sharedBody, query.body.tokens.length, target.body.tokens.length);
          const sharesTopic = () => [...query.body.topicSet].some((topic) => target.body.topicSet.has(topic));
          if (bodyJaccard >= 0.45 || (titleJaccard >= 0.45 && sharesTopic())) {
            matched = true;
            score = Math.max(titleJaccard, Math.min(0.89, (titleOverlap + bodyJaccard) / 2));
          }
        }

        if (matched) bestByIdx.set(idx, { kind: "overlap", score: Math.round(score * 100) / 100 });
      }
    }

    return [...bestByIdx.entries()]
      .sort((a, b) => b[1].score - a[1].score || a[0] - b[0])
      .slice(0, maxMatches)
      .map(([idx, { kind, score }]) => {
        const target = items[idx]!;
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
  const queries = candidates.map((cand): CandidateQuery => ({
    exactTitle: exactKey(cand.title),
    titleTokens: contentTokens(cand.title),
    body: new IdeaBody(cand.title, cand.rubric ?? [], cand.topics ?? []),
    promptKeys: (cand.prompts ?? []).map(exactKey).filter((p) => p.length >= MIN_EXACT_PROMPT_LEN),
    excludeId: excludeIdeaId,
    // An explicit distinction resolves lexical overlap, never an identical title or prompt.
    skipOverlapWith: new Set(cand.links?.filter(l => l.type === "contrast" || l.type === "prerequisite").map(l => l.ideaId)),
  }));
  // What the candidates can match: an existing idea with none of it is discarded without being indexed.
  const titles = new Set(queries.map((q) => q.exactTitle));
  const prompts = new Set(queries.flatMap((q) => q.promptKeys));
  const tokens = new Set(queries.flatMap((q) => (q.titleTokens.length >= MIN_OVERLAP_TOKENS ? q.titleTokens : [])));
  const results: DuplicateCheckResult[] = candidates.map((_, index) => ({ index, matches: [] }));
  // Keep the index bounded without silently missing recently added ideas in large notebooks.
  let block = new IdeaSearchIndex();
  let blockSize = 0;
  const flush = () => {
    if (blockSize === 0) return;
    const index = block;
    block = new IdeaSearchIndex();
    blockSize = 0;
    for (const result of results) {
      result.matches.push(...index.query(queries[result.index]!, maxMatchesPerIdea));
      result.matches.sort((a, b) => b.score - a.score);
      result.matches = result.matches.slice(0, maxMatchesPerIdea);
    }
  };
  return {
    add(existing) {
      if (candidates.length === 0) return;
      const { idea } = existing;
      const exactTitle = exactKey(idea.title);
      const titleTokens = tokens.size > 0 ? contentTokens(idea.title) : [];
      const sharedTokens = titleTokens.filter((t) => tokens.has(t));
      const sharedPrompts = prompts.size > 0 ? exactPromptKeys(idea).filter((key) => prompts.has(key)) : [];
      if (sharedTokens.length > 0 || sharedPrompts.length > 0 || titles.has(exactTitle)) {
        block.add(indexedIdea(existing, exactTitle, titleTokens, sharedPrompts), sharedTokens);
      }
      blockSize += 1;
      if (blockSize === MAX_INDEXED_IDEAS) flush();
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

const MAX_SPOILER_WORDS = 4;

/**
 * Conservative prompt-spoiler check: catches alt-text spoilers, binary-choice giveaways,
 * and recall cards whose entire short answer appears verbatim inside the prompt.
 */
export function hasPromptSpoiler(idea: Pick<Idea, "cards">): boolean {
  for (const card of idea.cards) {
    if (!card.answer) continue;
    if (card.media?.some((m) => m.alt && svgRevealsAnswer(m.alt, card.answer!))) return true;
    if (isBinaryChoicePrompt(card.prompt, card.answer)) return true;
    // Only short answers count, and an acronym or a formula is one or two words.
    if (card.form === "recall" && !hasMoreWordsThan(card.answer, MAX_SPOILER_WORDS)) {
      const trimmedAns = card.answer.trim();
      const normAns = normalizeText(trimmedAns);
      if (!normAns || STOPWORDS.has(normAns)) continue;
      const ansWords = normAns.split(" ");
      const isShortAcronymOrFormula = normAns.length >= 2 && normAns.length <= 4 && (/^[A-Z]{2,4}$/.test(trimmedAns) || /\d/.test(trimmedAns));
      if ((normAns.length >= 4 && normAns.length <= 40 && ansWords.length <= MAX_SPOILER_WORDS) || isShortAcronymOrFormula) {
        const normPrompt = normalizeText(card.prompt);
        if (normPrompt && ` ${normPrompt} `.includes(` ${normAns} `)) return true;
      }
    }
  }
  return false;
}

const SIGNAL_WEIGHT: Record<HealthSignal, number> = {
  // Lo ha dicho la persona: va por delante de cualquier indicio.
  "flagged-card": 100,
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

export interface HealthAnalysis {
  activeCount: number;
  flagged: number;
  candidates: HealthCandidate[];
}

/** Ideas looked at between two pauses. */
const HEALTH_STEP = 200;

/**
 * Pure bounded health analysis over active ideas and recent 30-day reviews.
 * Shared by MCP `get_learning_context` (`goal: "health"`) and API `GET /v1/notebooks/:id/suggestions`.
 */
export function analyzeNotebookHealth(
  ideas: readonly HealthIdeaInput[],
  reviews: readonly Review[],
  now: Date,
  options: AnalyzeHealthOptions = {},
): HealthAnalysis {
  return runSteps(notebookHealthSteps(ideas, reviews, now, options));
}

/** `analyzeNotebookHealth` for a server that has to answer others in between. */
export function* notebookHealthSteps(
  ideas: readonly HealthIdeaInput[],
  reviews: readonly Review[],
  now: Date,
  options: AnalyzeHealthOptions = {},
): Steps<HealthAnalysis> {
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
  yield;
  const describe = (item: HealthIdeaInput): IndexedIdea =>
    indexedIdea(
      item,
      exactKey(item.idea.title),
      contentTokens(item.idea.title),
      options.cardChecks?.get(item.idea.id)?.promptKeys ?? exactPromptKeys(item.idea),
    );
  const index = new IdeaSearchIndex();
  const items: IndexedIdea[] = [];
  for (const item of active.slice(0, MAX_INDEXED_IDEAS)) {
    const entry = describe(item);
    index.add(entry);
    items.push(entry);
    if (items.length % HEALTH_STEP === 0) yield;
  }
  /** The first ideas of each topic, only needed when an idea without contrasts was confused with something. */
  let byTopic: Map<string, string[]> | undefined;
  const topicPeers = (topic: string): readonly string[] => {
    if (!byTopic) {
      byTopic = new Map();
      for (const entry of items) {
        for (const key of entry.body.topicSet) {
          const list = byTopic.get(key);
          if (!list) byTopic.set(key, [entry.ideaId]);
          else if (list.length < MAX_POSTINGS_PER_TOKEN) list.push(entry.ideaId);
        }
      }
    }
    return byTopic.get(topic) ?? [];
  };

  const flagsByIdea = new Map<string, HealthFlag[]>();
  for (const { ideaId, cardId, note } of options.flags ?? []) {
    const flag = { cardId, ...(note ? { note } : {}) };
    const known = flagsByIdea.get(ideaId);
    if (known) known.push(flag);
    else flagsByIdea.set(ideaId, [flag]);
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
    if (idx % HEALTH_STEP === 0) yield;
    const item = active[idx]!;
    const { idea } = item;
    const indexed = items[idx] ?? describe(item);
    const miss = misses.get(idea.id);
    const missCount = miss?.count ?? 0;
    const repeatedMiss = missCount >= 2;
    const unclearCount = miss?.reasons.get("unclear_card") ?? 0;
    const confusedCount = miss?.reasons.get("confused") ?? 0;
    const didNotUnderstandCount = miss?.reasons.get("did_not_understand") ?? 0;

    const matches = index.query({
      exactTitle: indexed.exactTitle,
      titleTokens: indexed.titleTokens,
      body: indexed.body,
      promptKeys: indexed.promptKeys,
      excludeId: idea.id,
      skipOverlapWith: indexed.contrastIds,
    });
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

    const flags = flagsByIdea.get(idea.id);
    const signals: HealthSignal[] = [];
    if (flags) signals.push("flagged-card");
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
        for (const topic of indexed.body.topicSet) {
          for (const peerId of topicPeers(topic)) {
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
      ...(flags ? { flags } : {}),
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
  return runSteps(notebookSuggestionSteps(ideas, reviews, now, options));
}

/** `notebookSuggestions` for a server that has to answer others in between. */
export function* notebookSuggestionSteps(
  ideas: readonly HealthIdeaInput[],
  reviews: readonly Review[],
  now: Date,
  options: AnalyzeHealthOptions & { limit?: number } = {},
): Steps<{ active: number; suggestions: NotebookSuggestion[] }> {
  const { limit = 20, ...healthOpts } = options;
  const { activeCount, candidates } = yield* notebookHealthSteps(ideas, reviews, now, { ...healthOpts, keep: Math.max(0, limit) });
  const suggestions: NotebookSuggestion[] = candidates.map((c) => ({
    ideaId: c.item.idea.id,
    title: c.item.idea.title,
    phase: c.item.state.phase,
    forms: [...new Set(c.item.idea.cards.map((card) => card.form))],
    signals: c.signals,
    ...(c.relatedIds.length > 0 ? { relatedIds: c.relatedIds } : {}),
    ...(c.recentMisses ? { recentMisses: c.recentMisses } : {}),
    ...(c.flags ? { flags: c.flags } : {}),
  }));
  return { active: activeCount, suggestions };
}
