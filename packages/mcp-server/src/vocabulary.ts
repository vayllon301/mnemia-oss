import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { Grade, Id, SourceProvider, Term, TermPrompt, TermStatus } from "@silgori/format";
import { planVocabulary, vocabularyCounts } from "@silgori/scheduler";
import { z } from "zod";
import type { Store, TermReviewFailure } from "./store.js";

const MAX_TERMS_PER_CALL = 30;
const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

/** Anotaciones de una herramienta, con las que cada cliente decide qué confirma con la persona. */
export const annotations = (title: string, hints: { readOnly?: boolean; destructive?: boolean; idempotent?: boolean }) => ({
  title,
  readOnlyHint: hints.readOnly ?? false,
  destructiveHint: hints.destructive ?? false,
  idempotentHint: hints.idempotent ?? false,
  openWorldHint: false,
});

const ListTerms = z.object({
  notebookId: Id.optional(),
  status: TermStatus.optional().describe('"proposed" (waiting for the person\'s decision) or "active" (in the vocabulary)'),
  query: z.string().trim().min(1).max(200).optional().describe("Text search filter"),
  limit: z.number().int().min(1).max(500).default(100).describe("Max results (default 100)"),
  offset: z.number().int().min(0).default(0).describe("Pagination offset"),
});

const AddTerms = z.object({
  notebookId: Id,
  provider: SourceProvider.default("manual").describe("AI the terms are created from"),
  conversationTitle: z.string().trim().max(200).optional().describe("Short title of the conversation (2 to 6 words, in the person's language)"),
  enableVocabulary: z
    .boolean()
    .default(false)
    .describe("Turns the vocabulary of this notebook on; only when the person asked for it or agreed to it"),
  terms: z
    .array(
      z.object({
        term: Term.shape.term.describe("The word, acronym or expression alone, spelled as it is used"),
        meaning: Term.shape.meaning.describe(
          "What it means, in one short sentence that does not contain the term. For an acronym, its expansion and what it is",
        ),
        example: Term.shape.example.describe("A sentence that uses the term"),
        ideaId: Id.optional().describe("Saved idea that explains it (from list_ideas), if there is one"),
        lookupOnly: z.boolean().default(false).describe("True to keep it only for looking it up, without reviewing it"),
      }),
    )
    .min(1)
    .max(MAX_TERMS_PER_CALL),
});

const TermIds = z.object({ termIds: z.array(Id).min(1).max(200) });

const GetVocabularySession = z.object({
  notebookId: Id.optional(),
  practice: z.boolean().default(false).describe("True to practice terms that are not due; those answers are not recorded"),
});

const RecordTermReview = z.object({
  termId: Id,
  prompt: TermPrompt.describe('Side that was asked: "term" (the meaning is recalled) or "meaning" (the term is recalled)'),
  grade: Grade,
  reviewId: Id.optional().describe("Unique id of this review; reusing it on a retry avoids counting the answer twice"),
});

const FAILURES: Record<TermReviewFailure, string> = {
  not_found: "The term does not exist.",
  proposed: "The term is still a proposal: it can be reviewed once the person accepts it.",
  lookup_only: "The term is kept for lookup only, so it has no reviews.",
  not_due: "The term is not due yet, so nothing was recorded: answering it now is practice.",
  conflict: "That reviewId already belongs to another review. Use a new one.",
  full: "Nothing was recorded: this account has reached its limit of vocabulary reviews.",
};

/** Las que registra `registerVocabularyTools`: fuera de `tools/list` mientras el vocabulario está apagado. */
export const VOCABULARY_TOOLS: ReadonlySet<string> = new Set([
  "list_terms",
  "add_terms",
  "accept_terms",
  "discard_terms",
  "get_vocabulary_session",
  "record_term_review",
]);

/** Las herramientas del vocabulario, si el almacén lo tiene. */
export function registerVocabularyTools(server: McpServer, store: Store, now: () => Date): void {
  const vocabulary = store.vocabulary;
  if (!vocabulary) return;
  const missing = (id: string) => fail(`Notebook ${id} does not exist. Pass its id, not its title.`);

  server.registerTool(
    "list_terms",
    {
      title: "List vocabulary",
      description:
        "Lists the vocabulary of the notebooks: terms (acronyms, new words) with their meaning, kept apart from ideas. Includes the proposals waiting for a decision (`status: \"proposed\"`) and the ids of the notebooks with vocabulary turned on. Supports filters by notebook, status and text, and pagination.",
      inputSchema: ListTerms,
      annotations: annotations("List vocabulary", { readOnly: true, idempotent: true }),
    },
    async ({ notebookId, status, query, limit, offset }) => {
      if (notebookId && !(await store.getNotebook(notebookId))) return missing(notebookId);
      const [entries, enabled] = await Promise.all([vocabulary.listTerms(notebookId), vocabulary.listVocabularyNotebooks()]);
      const needle = query?.toLowerCase();
      const found = entries.filter(
        (e) =>
          (!status || e.status === status) &&
          (!needle || [e.term.term, e.term.meaning, e.term.example ?? ""].some((text) => text.toLowerCase().includes(needle))),
      );
      const page = found.slice(offset, offset + limit);
      return json({
        terms: page.map(({ term, status: termStatus, state }) => ({
          id: term.id,
          notebookId: term.notebookId,
          term: term.term,
          meaning: term.meaning,
          ...(term.example !== undefined ? { example: term.example } : {}),
          ...(term.ideaId !== undefined ? { ideaId: term.ideaId } : {}),
          status: termStatus,
          lookupOnly: !term.review,
          ...(term.review ? { phase: state.phase, due: state.due } : {}),
        })),
        total: found.length,
        hasMore: offset + page.length < found.length,
        enabledNotebookIds: notebookId ? enabled.filter((id) => id === notebookId) : enabled,
      });
    },
  );

  server.registerTool(
    "add_terms",
    {
      title: "Add vocabulary",
      description:
        "Saves proposed terms (acronyms, new words) with their meaning in the vocabulary of a notebook, for a proposal the person has seen. They wait as proposals until accepted, are reviewed apart from ideas, and their first review is from the next day on. A term the notebook already has is not saved again and comes back in `existing`. If the notebook has vocabulary turned off, nothing is saved unless `enableVocabulary` is true.",
      inputSchema: AddTerms,
      annotations: annotations("Add vocabulary", {}),
    },
    async ({ notebookId, provider, conversationTitle, enableVocabulary, terms }) => {
      if (!(await store.getNotebook(notebookId))) return missing(notebookId);
      const enabled = (await vocabulary.listVocabularyNotebooks()).includes(notebookId);
      if (!enabled && !enableVocabulary) {
        return fail(
          "Nothing was saved: this notebook has vocabulary turned off. If the person wants it, call add_terms again with `enableVocabulary: true`.",
        );
      }
      const linked = [...new Set(terms.flatMap((t) => t.ideaId ?? []))];
      const ideas = await Promise.all(linked.map((id) => store.getIdea(id)));
      const unknown = linked.filter((_, i) => ideas[i] === undefined);
      if (unknown.length > 0) return fail(`Nothing was saved. These ideas do not exist: ${unknown.join(", ")}.`);
      const createdAt = now().toISOString();
      const { added, existing } = await vocabulary.addTerms(
        notebookId,
        terms.map(({ lookupOnly, term, meaning, example, ideaId }) => ({
          term: {
            id: randomUUID(),
            notebookId,
            term,
            meaning,
            ...(example !== undefined ? { example } : {}),
            ...(ideaId !== undefined ? { ideaId } : {}),
            review: !lookupOnly,
            source: { provider, ...(conversationTitle ? { conversationTitle } : {}) },
            createdAt,
          },
          status: "proposed" as const,
          deferFirstReview: true,
        })),
      );
      if (!enabled) await vocabulary.setVocabulary(notebookId, true);
      return json({ added: added.map((t) => ({ id: t.term.id, term: t.term.term })), existing, status: "proposed" });
    },
  );

  server.registerTool(
    "accept_terms",
    {
      title: "Accept vocabulary",
      description: "Accepts the proposed terms the person approved, so that they become part of the vocabulary and enter vocabulary reviews.",
      inputSchema: TermIds,
      annotations: annotations("Accept vocabulary", { idempotent: true }),
    },
    async ({ termIds }) => json({ accepted: await vocabulary.acceptTerms(termIds) }),
  );

  server.registerTool(
    "discard_terms",
    {
      title: "Discard proposed vocabulary",
      description: "Deletes proposed terms the person rejected. Terms that were already accepted are not touched.",
      inputSchema: TermIds,
      annotations: annotations("Discard proposed vocabulary", { destructive: true, idempotent: true }),
    },
    async ({ termIds }) => json({ discarded: await vocabulary.discardTerms(termIds) }),
  );

  server.registerTool(
    "get_vocabulary_session",
    {
      title: "Vocabulary session",
      description:
        "Returns the terms to review now, apart from ideas, from the notebooks with vocabulary turned on or from one notebook. In each item `question` is the side to ask and `answer` the hidden side. With `practice: true` it also includes terms that are not due; those answers never count as reviews. `enabled: false` means that vocabulary is turned off there.",
      inputSchema: GetVocabularySession,
      annotations: annotations("Vocabulary session", { readOnly: true, idempotent: true }),
    },
    async ({ notebookId, practice }) => {
      if (notebookId && !(await store.getNotebook(notebookId))) return missing(notebookId);
      const [entries, enabled, pausedIds] = await Promise.all([
        vocabulary.listTerms(notebookId),
        vocabulary.listVocabularyNotebooks(),
        notebookId ? undefined : store.listPausedNotebooks?.(),
      ]);
      const on = new Set(enabled);
      const paused = new Set(pausedIds);
      const active = entries.filter((e) => e.status === "active" && on.has(e.term.notebookId) && !paused.has(e.term.notebookId));
      const pausedOn = [...on].filter((id) => paused.has(id)).length;
      const at = now();
      const counts = vocabularyCounts(active, at);
      const items = planVocabulary(active, at, { practice });
      const next = active.filter((e) => e.term.review).map((e) => e.state.due).sort()[0];
      return json({
        practice,
        due: counts.due,
        new: counts.new,
        items: items.map(({ entry: { term, state }, prompt }) => ({
          termId: term.id,
          prompt,
          question: prompt === "term" ? term.term : term.meaning,
          answer: prompt === "term" ? term.meaning : term.term,
          ...(term.example !== undefined ? { example: term.example } : {}),
          isNew: state.phase === "new",
        })),
        ...(items.length === 0 ? { nextDue: next ?? null } : {}),
        ...(items.length === 0 && pausedOn > 0 ? { pausedNotebooks: pausedOn } : {}),
        // Sin esto parecería que no toca nada, cuando es que está apagado.
        ...((notebookId ? on.has(notebookId) : on.size > 0) ? {} : { enabled: false }),
      });
    },
  );

  server.registerTool(
    "record_term_review",
    {
      title: "Record vocabulary review",
      description:
        "Records the grade the person gave to a term that was due, after trying to recall it, and returns when it is due again. It counts for the streak. A settled term that is not due yet is not recorded.",
      inputSchema: RecordTermReview,
      annotations: annotations("Record vocabulary review", {}),
    },
    async ({ termId, prompt, grade, reviewId }) => {
      const outcome = await vocabulary.reviewTerm({ id: reviewId ?? randomUUID(), termId, prompt, grade, reviewedAt: now().toISOString() });
      if (!outcome.ok) return fail(FAILURES[outcome.reason]);
      return json({ recorded: true, duplicate: outcome.duplicate, nextDue: outcome.state.due, phase: outcome.state.phase, repeatInSession: grade === "again" });
    },
  );
}
