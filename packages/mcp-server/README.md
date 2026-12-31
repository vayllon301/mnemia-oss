# `@silgori/mcp-server`

Self-hosted MCP server for spaced repetition. Your assistant (Claude, ChatGPT,
Gemini or another MCP client) proposes ideas worth remembering from the
conversation. They wait in an inbox until you accept or archive them, and then you
review them in the chat, scheduled with FSRS.

Part of [Silgori](https://github.com/vayllon301/silgori-oss).

## Run it

From the public repository root, with Node.js 22.13 or later and pnpm 10:

```bash
pnpm install --frozen-lockfile
pnpm build
claude mcp add silgori -- node "$PWD/packages/mcp-server/dist/cli.js"
```

For Claude Desktop, set the absolute path to the built file in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "silgori": {
      "command": "node",
      "args": ["/absolute/path/to/silgori-oss/packages/mcp-server/dist/cli.js"]
    }
  }
}
```

By default it speaks MCP over stdio. With `--http` it serves Streamable HTTP at
`http://127.0.0.1:3333/mcp` (change it with `--host` and `--port`). Over HTTP it
also serves its [MCP Server Card](https://modelcontextprotocol.io/seps/2127-mcp-server-cards)
at `/mcp/server-card`, a public JSON document (CORS open, `ETag`, one hour of cache)
that describes the endpoint so clients can discover it without connecting. With
`SILGORI_TOKEN`, the card says the endpoint needs an `Authorization` header, never
the token itself.

| Variable | What it does |
| --- | --- |
| `SILGORI_DATA_FILE` | Data file. Default: `~/.silgori/store.json` |
| `SILGORI_TOKEN` | HTTP mode: if set, requests must carry it as a Bearer token. Optional on localhost, mandatory on any other host |
| `SILGORI_ALLOWED_ORIGINS` | HTTP mode: values of the `Origin` header to accept, separated by commas. Others are rejected. It does not add CORS headers |

Add `--vocabulary` if you want to keep acronyms and new words too (see
[Tools](#tools)). It lets the assistant turn vocabulary on in a notebook; without it,
and until a notebook has it on, those tools take no space in your conversations.

Tool descriptions and messages are in English, because the assistant reads them. They
tell it to talk to the person in their language and to write ideas and cards in the
language of the notebook. `create_notebook` requires that language (a BCP 47 code, such
as `pt-BR`), and `list_notebooks` returns it. Your ideas can be in any language; the
warning about questions that ask for a list only knows English, Spanish, Portuguese,
French and German, and stays quiet in others.

The assistant chooses what to keep based on your goal. You can learn a name
(vocabulary), distinguish concepts, explain a mechanism, decide when a choice
makes sense, or map how the parts of a system or industry depend on each other.
You can start with the big picture. There is no required order or quota.

The idea captures what carries over to another case. Its cards can use specific
examples. For instance, a card about caching might ask “Why can fetching nearby
bytes help when you read each element of an array only once?” Another can ask
what changes when you skip a whole cache line between reads. Both test spatial
locality. Learning the name itself belongs in the separate vocabulary session.

## Tools

| | |
| --- | --- |
| Notebooks | `create_notebook`, `list_notebooks` |
| Proposals | `add_ideas`, `list_inbox`, `accept_ideas`, `archive_ideas`, `restore_ideas` |
| Ideas | `list_ideas`, `get_ideas`, `update_idea`, `add_cards`, `link_ideas`, `unlink_ideas` |
| Reviews | `start_review`, `reveal_answer`, `submit_grade`, `resume_review`; classic `get_review_session`, `record_review`; `get_stats` |
| Vocabulary | `list_terms`, `add_terms`, `accept_terms`, `discard_terms`, `get_vocabulary_session`, `record_term_review` |
| Study advice and exercises | `get_learning_context` |
| Settings | `get_settings`, `update_settings` |
| Media *(when a host attaches `media`)* | `save_diagram`, `create_image_upload_link`, `upload_image` (`io.modelcontextprotocol/files`) |
| Interactive views *(clients with MCP Apps; only the views call them)* | `app_submit_grade`, `app_accept_ideas`, `app_archive_ideas` |

**Answers stay hidden until you try.** `start_review` returns only the first
question and an opaque `session`, with no idea titles, answers or later cards.
`reveal_answer` returns the answer once you have tried, and `submit_grade`
records your grade and returns the next question. The server derives each review
id from the session, so a retried `submit_grade` never records a review twice.
The classic `get_review_session` returns every card with its answer up front and
stays for clients that already use it.

**Vocabulary is separate from ideas.** A notebook can also keep terms: acronyms and
new words with their meaning. It is off in each notebook until you ask for it. Proposed
terms wait until you accept them, and can be kept for lookup only. Each term has one
FSRS schedule, shared by both directions (from the term to its meaning and back), and
is reviewed with `get_vocabulary_session` and `record_term_review`, never among the
ideas. A term that is not due can be practiced, and practice is not recorded. A `Store`
without the optional `vocabulary` member does not have these tools.

**What is off takes no context.** Tools and server instructions are loaded in every
conversation, including those that never use Silgori. While no notebook has vocabulary
on, its six tools stay out of `tools/list` and out of the instructions. Start the
server with `--vocabulary` (or pass `offerVocabulary: true` to `createSilgoriServer` or
`handleMcpRequest`) to offer them from the start, so that you can turn vocabulary on
from the chat. With `personalizedExplanations` off, the instructions stop asking for
that context and `get_learning_context` is listed without the goals it would not answer.
Hidden tools still answer calls, because a client can keep an older list. Input schemas
omit what only the server checks (the date pattern, `minLength: 1` and the largest
safe integer), except in `upload_image`, which follows the files extension literally.

**Continue a review anywhere.** With the included stores, a session lives in the
data file and `session` is a short token (`ms1.<id>.<step>`). `resume_review`
returns the pending question of the latest unfinished session, so a review
started in one assistant or conversation can go on in another with the same data.
The server stores only idea and card ids, the queue, the pace, whether the answer
was shown and a step counter: never chat text or answers. A session expires after
a day without activity, and the 20 most recent are kept. On resume, ideas archived
since then, or reviewed elsewhere after the session started, leave the queue
(`removedFromQueue`). Two assistants answering the same step record one review:
the second gets the same `reviewId` with `duplicate: true` if it sent the same
grade, or an error with the current `session` if it sent another. A `Store`
without the optional session methods keeps the self-contained `mr1.` tokens, and
`resume_review` is not offered. Old `mr1.` tokens are still accepted.

**Structured results.** On protocol `2025-06-18` and later, the read and review
tools (`list_notebooks`, `list_ideas`, `get_ideas`, `list_inbox`, `get_stats`,
`start_review`, `reveal_answer`, `submit_grade`, `resume_review`) declare an
`outputSchema` and return the same JSON in `structuredContent` and in the text
content. Arrays are wrapped in an object (`{ notebooks }`, `{ ideas }`). For each
idea, `list_ideas` only guarantees `id`, `title`, `topics` and `status`; it also
sends `notebookId`, `forms`, `links`, `phase` and `due`, but do not rely on them:
a later version may drop them to keep the list short. Older
clients, and HTTP requests without the `MCP-Protocol-Version` header, get the text
only. On protocol `2026-07-28`, `tools/list`, `prompts/list` and
`server/discover` carry a one-hour cache hint scoped to the caller (`private`):
the tool list and the instructions depend on the account. Tool results carry no cache
hint.

**Not implemented: events and tasks.** The SDK this server uses has no runtime
for the `io.modelcontextprotocol/events` extension (`events/poll`, `events/stream`
and webhooks) or for tasks, and the HTTP mode keeps no session to push them on.

**You decide, in a form when the app has them.** In clients that support MCP
forms (elicitation on protocol `2026-07-28`), `submit_grade` and `record_review`
ask you for the grade in a form and ignore the grade sent by the model, and
`accept_ideas` lets you tick which ideas to accept. Forms use the notebook's
language (English, Spanish, Brazilian Portuguese, French or German). Other
clients keep the chat confirmation.

**New ideas wait a day.** An idea saved from a conversation can be reviewed from the
day after it was created (in your time zone, if you set it with `update_settings`;
otherwise 24 hours later), once you have accepted it. When nothing is due,
`start_review` returns no `question` (and `get_review_session` no `items`), and `empty` says why: `scheduled` is how many
active ideas are waiting, `nextDue` is when the first of them is due (`null` if there
are none) and `inbox` is how many ideas you have not accepted yet.

For a short review, call `start_review` with `minutes` set to 2, 5 or 10.
For a backlog, use `allDue: true` to review up to 100 previously started ideas
at a time. Choose one option and omit `limit`. Record the answers before
requesting another batch.

With an `again` grade, `submit_grade` and `record_review` accept an optional `failureReason`
chosen by the learner (`forgot`, `confused`, `could_not_apply`,
`did_not_understand` or `unclear_card`). Ask before recording the review and
leave the field out if they skip it. The reason has no effect on scheduling.
With a time zone set, `get_stats` includes a seven-day summary and can suggest
an idea and a specific form to practice. Keep practice out of `submit_grade` and `record_review`.

## Interactive views in the chat (MCP Apps)

In clients that render [MCP Apps](https://modelcontextprotocol.io/extensions/apps)
(extension `io.modelcontextprotocol/ui`, revision `2026-01-26`), five tools open an
interactive view in the conversation:

| View | Resource | Opened by |
| --- | --- | --- |
| Review | `ui://silgori/review.html` | `start_review`, `resume_review` |
| Inbox | `ui://silgori/inbox.html` | `list_inbox`, `add_ideas` |
| Progress | `ui://silgori/progress.html` | `get_stats` |

- **Review.** The person reads the question (and its media), writes an answer in the
  deep pace (it never leaves the view), reveals the answer, title and rubric, and picks
  one of the four grades. After a repeated miss the view offers an optional reason.
  The view calls `reveal_answer` itself, so answers never reach the model. When the
  session ends, the model gets the number of reviews, the grades and the positions of
  the questions graded *Again*, never their text.
- **Inbox.** Proposed ideas with their cards, to tick and accept or archive. An idea
  that changed elsewhere is shown again instead of being accepted.
- **Progress.** Streak, retention, the week and first attempts by form, with a button
  that asks the assistant for the suggested practice.

The views grade, accept and archive through `app_submit_grade`, `app_accept_ideas`
and `app_archive_ideas` (`_meta.ui.visibility: ["app"]`). The person's click in the
view is the decision, so these tools never open a form. On protocol `2026-07-28`
they are listed and accepted only for requests that declare the extension, and the
other tools then drop their `_meta.ui` links. On earlier protocols, a connection says
what it supports in `initialize`; stateless HTTP (`handleMcpRequest`) cannot tell, so
it lists them. There they can do no more than `record_review`, `accept_ideas` and
`archive_ideas` already do.

When the client renders the review view, `start_review` tells the model that the
review happens there and returns only the pace and progress (as text and in
`structuredContent`); the question and `session` travel in
`_meta["app.silgori/view"]`, which reaches the view and not the model. Clients without
the extension get the usual result. `resume_review` hides the answer again even if
another conversation had revealed it, so whoever resumes reveals it before grading.

The views follow the host's theme and fonts (falling back to Silgori's own colors),
speak the host's language, else the notebook's, else English (English, Spanish,
Brazilian Portuguese, French and German), and report their size. ChatGPT runs the
same views: the tools also carry its documented compatibility keys
(`openai/outputTemplate`, `openai/widgetCSP`, `openai/widgetPrefersBorder`,
`openai/visibility`, `openai/widgetAccessible`), and the views use only the standard
bridge, not `window.openai`. ChatGPT's model also reads `structuredContent`, which
never carries answers, questions or the session token.

The views load nothing from outside by default, so an image in a card shows its
alternative text. To let them load your media, pass its origins (HTTPS only):

```ts
import { createSilgoriServer, memoryStore } from "@silgori/mcp-server";

const store = memoryStore();
createSilgoriServer(store, { apps: { mediaOrigins: ["https://media.example.com"] } });
createSilgoriServer(store, { apps: false }); // no views
```

### Preview the views

From the repository root, after `pnpm install`:

```bash
pnpm --filter @silgori/mcp-server apps:preview             # builds, then serves http://127.0.0.1:4718/
pnpm --filter @silgori/mcp-server apps:preview -- --port 4800
```

The page plays the chat client against an in-memory server with a Spanish demo
notebook (a few weeks of reviews, ideas due today, one with a public-domain
micrograph from Wikimedia Commons, and ideas waiting in the inbox). It loads each view
in a sandboxed iframe with the CSP the resource declares, passes its tool calls to
the server, and shows what the model receives. Switch the theme, language, width and
sample host CSS variables at the top; *Reset data* seeds the notebook again.

## Learning across subjects

Try “Find two ideas I know from different subjects. Let me work out the
connection, its limits and a prediction in a new case.” Clients with MCP
prompts also offer `learning_connect`, `learning_analogy`, `learning_tension`,
`learning_study`, `learning_health`, `learning_apply` and `learning_teach`, plus
`socratic_teaching`, `review_session` and `knowledge_repair`.

`get_learning_context` is read-only. It returns active ideas for the signed-in
person, optionally scoped by `notebookId`. Each group defaults to 8 entries
(`limit` 2–20, `offset` per group). Choose a `goal`:

| Goal | What the assistant receives |
| --- | --- |
| `teach` | Up to five active ideas relevant to an explanation, including linked prerequisites or contrasts, last attempt and misses in 30 days |
| `study` (default) | Ready count, ideas in learning or relearning, misses in the last 30 days, weak prerequisites of struggling ideas and a sample of settled ideas |
| `apply` | Ideas and key points for a fresh scenario. Ask for a decision, wait for the attempt and show a worked answer. |
| `connect` | Settled ideas sampled across notebooks and topics (with notebook titles, rubrics and existing links) to compare across contexts |
| `analogy` | A familiar example for learning a concept in the conversation or an unfamiliar saved idea |
| `tension` | Settled ideas to examine for competing objectives, exceptions and changes of assumptions |
| `health` | Candidates with repeated titles, repeated misses, unmastered prerequisites, wording warnings or only recall cards |
| `prerequisites` | Linked prerequisites of the ideas matching `topic`, weakest first, then ideas matching the foundation `terms` |
| `gaps` | Ideas around `topic` (or the whole scope) with misses in 30 days, low recall probability, `did_not_understand` or `could_not_apply` reasons, or unmastered prerequisites |
| `confusions` | Ideas the learner marked as `confused` in 30 days, with the ideas they are contrast-linked to |
| `explain` | A compact plan for an explanation: `takeAsKnown`, `recallFirst`, `avoidAssuming`, `distinguishFrom` and `analogySources` (up to three each) |

For example, before explaining Adam, a client can call
`get_learning_context({goal: "teach", topic: "Adam", terms: ["gradient descent", "momentum"]})`.
Use short terms in the language of the notes. The server matches whole phrases in
titles, topics and rubrics across notebooks by default. It returns no unrelated
fallback. The client decides when to call. The store setting `personalizedExplanations`
defaults to true. Set it to false in the host store to disable this automatic context.
The MCP tool `update_settings` cannot change it. Explicit study tools remain available.

For an exercise, `focusId` pins one source idea. It must be settled (FSRS
phase `review`) except when learning by analogy. The server samples across
topics and provides rubrics. The chat assistant checks for a defensible
relationship and can decline to suggest a pair. It asks one question at a
time, gives feedback and leaves the schedule and streak alone. Keep this
separate from a scheduled review because titles and rubrics can reveal answers.

`prerequisites`, `gaps`, `confusions` and `explain` keep evidence apart. Each
idea has a `status` (`new`, `learning`, `fragile` or `settled`), `signals` tagged
with their evidence kind, `demonstrated` (the learner's own graded reviews: how
many succeeded, the date, form and grade of the last success, misses and the
reasons they chose in the last 30 days) and `estimated` (the FSRS phase and the
current recall probability). Nothing comes from the assistant, and the server
stores no assistant hypotheses, topics or terms. They never return cards or
answers, but titles can reveal answers, so keep them out of reviews. Like
`teach`, they answer `enabled: false` without reading anything when
`personalizedExplanations` is off. A recall probability under 0.8 and the order
of gaps are untested heuristics.

Health signals are prompts for inspection. Check the actual cards and ask
for approval before making any change. Nothing is automatically merged or saved.
If a proposal overlaps with a saved idea, compare the answers. When one answer
works for both, offer to add a card with `add_cards` and keep the learner’s progress.

## Skills

The server publishes its teaching workflows as skills with the MCP skills
extension (`io.modelcontextprotocol/skills`), at
`skill://silgori/<name>/SKILL.md`:

| Skill | What it guides |
| --- | --- |
| `capture-learning` | Turning a conversation into ideas, rubrics and cards sent to the inbox for the learner to accept |
| `socratic-teaching` | Questions before explanations, adapted to prerequisites, gaps and confusions |
| `review-session` | Retrieval first, hidden answers, the answer always shown and the learner's own grade |
| `transfer-practice` | Applying settled ideas to fresh cases, never recorded as a review |
| `knowledge-repair` | Investigating misses and confusions and proposing card or rubric fixes for approval |
| `cross-domain-learning` | Connecting ideas across notebooks, analogies and tensions |
| `notebook-curation` | Duplicates, weak cards and rubrics, and links, changed only after approval |

Hosts list them with `skills/list` and read them with `resources/read`; they
also appear in `resources/list`. They are written in English and tell the
assistant to talk to the learner in their language. Skills and prompts come
from one source (`src/pedagogy.ts`), so `extract_ideas` and `learning_*` keep
returning the same guidance to clients without the extension, and the server
instructions keep the essential rules.

## Use your own storage

The tools only touch data through the `Store` interface. The package includes
`jsonFileStore` and `memoryStore`. To use a database, implement `Store` and pass it
in:

```ts
import { createMcpFetchHandler, createSilgoriServer, memoryStore, type Store } from "@silgori/mcp-server";

const store: Store = memoryStore(); // or your own implementation

// An McpServer from the official SDK: connect it to any transport.
const server = createSilgoriServer(store);

// Or a fetch handler (Request => Response) for Streamable HTTP.
const fetch = createMcpFetchHandler({ store, token: "a-long-random-token" });
```

Each method's contract is documented in
[`store.ts`](https://github.com/vayllon301/silgori-oss/blob/main/packages/mcp-server/src/store.ts).
`addIdeas`, `updateIdeas` and `review` must be atomic. To let reviews continue
across conversations, also implement `saveReviewSession` (an atomic
compare-and-set on the session `step`), `getReviewSession` and
`latestOpenReviewSession`.

## Limit what a connection can do

Over stdio, and with a personal token, every tool is available. A host that
gives OAuth tokens with narrower scopes can pass `toolScopeChallenge` to
`createSilgoriServer` or `handleMcpRequest`. It runs before every `tools/call`
with the tool name and the request's `authInfo`. Return `undefined` to allow
the call, or a `ScopeChallenge` (`{ scopes, errorDescription? }`) to refuse it.
Over HTTP the client then gets `403` with
`WWW-Authenticate: Bearer error="insufficient_scope", scope="…"` (the MCP scope
challenge), so it can ask the person for those scopes. On other transports the
call returns an error result. Return every scope the token should end up with,
not only the missing one: the new authorization replaces the old one.
`tools/list` is not filtered, because a client only learns that it can ask for
more by calling the tool. Pass the token's `authInfo` to `handleMcpRequest`;
its `resourceMetadataUrl` goes into the challenge. `guardToolScopes(server, check)`
adds the same check to an `McpServer` you built yourself.

```ts
import type { AuthInfo } from "@modelcontextprotocol/server";
import { handleMcpRequest, memoryStore, type ToolScopeChallenge } from "@silgori/mcp-server";

const store = memoryStore();
const reading = new Set(["list_notebooks", "list_ideas", "get_ideas", "list_inbox", "get_settings"]);

// Tokens with the "read" scope can only read; "write" opens everything else.
const check: ToolScopeChallenge = ({ toolName, authInfo }) =>
  reading.has(toolName) || authInfo?.scopes.includes("write") ? undefined : { scopes: ["read", "write"] };

export const handle = (request: Request, authInfo: AuthInfo) =>
  handleMcpRequest(request, store, { toolScopeChallenge: check, authInfo });
```

## How reviews are accepted

- Only active ideas accept reviews from `record_review`, which dates them with the
  server's clock. A restored idea goes back to where it was (inbox or active).
- `Store.review` also takes reviews with an earlier date, for example made offline. An
  idea that was archived from active accepts those dated before it was archived; one
  archived from the inbox accepts none.
- A deleted idea accepts no new reviews. The ones already saved still count towards
  the streak and totals.
- Repeating a review with the same `reviewId`, idea, grade and card (or form, if there
  was no card) saves nothing and returns `duplicate: true` with the original
  `reviewedAt`, even if the idea was deleted afterwards. Reusing a `reviewId` with any
  of those changed fails.

## The data file

Several processes on the same machine (for example, two MCP clients) can share the
data file. Each write takes a lock (`<file>.lock`), reads the file again, writes a
temporary file, checks that it still owns the lock and renames the file into place.

- While a live process holds the lock, others wait up to 5 seconds and then fail with a
  message that names the lock file and its PID. Locks left by dead processes are
  cleaned up automatically.
- If a lock gets stuck (for example, another program now has that PID), stop the
  Silgori servers that use the file and delete `<file>.lock`.

Limits:

- **One machine only.** Don't share the file over NFS or SMB, synced folders (iCloud
  Drive, Dropbox, OneDrive) or a volume mounted in several containers.
- **The file system needs hard links** (APFS, HFS+, ext4, XFS, Btrfs, NTFS). On exFAT
  or FAT it fails with a clear error.
- **A power cut** can lose the last write, but the file stays whole.
- **No migration between data versions yet.** A file saved by an incompatible version
  is rejected and left untouched. To start over, move it away.

## License

AGPL-3.0-only. Copyright (C) 2026 Víctor Fernández Ayllón. If you modify the server
and let others use it over a network, you must offer them the source of your version.

The source of each published version is the tag `v<version>` in
[silgori-oss](https://github.com/vayllon301/silgori-oss/tags), under `packages/mcp-server`.
