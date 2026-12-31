# `@silgori/scheduler`

Spaced-repetition scheduling for [Silgori](https://github.com/vayllon301/silgori-oss).
Intervals come from unmodified FSRS
([ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs)). On top of it, this
package decides what to ask in a session, in which order and with which card.

From the public repository root, run `pnpm install --frozen-lockfile` and
`pnpm pack:all`. In your own project, install the resulting local packages
from the same build:

```bash
npm install /path/to/silgori-oss/artifacts/silgori-format-*.tgz /path/to/silgori-oss/artifacts/silgori-scheduler-*.tgz
```

ESM, with types included. It does no I/O: you pass in the ideas and their state, and
store what it returns. It has no Node-specific code, so it also runs in the browser.

## Example

```ts
import { Idea } from "@silgori/format";
import { answerCurrent, createQueue, createScheduler, newSchedulingState, planSession } from "@silgori/scheduler";

const now = new Date();
const scheduler = createScheduler({ desiredRetention: 0.9 });

const idea = Idea.parse({
  id: "atp",
  notebookId: "biology",
  title: "Mitochondria produce ATP",
  rubric: ["They produce ATP", "Through cellular respiration"],
  topics: ["cell"],
  cards: [{ id: "atp-1", form: "recall", prompt: "What do mitochondria produce?", answer: "ATP" }],
  createdAt: now.toISOString(),
});

// One JSON-serializable state per idea and person.
let state = newSchedulingState(now);

// What to ask now, with the card chosen for each idea.
const session = planSession([{ idea, state }], now, { retrievability: scheduler.retrievability });
let queue = createQueue(session.items.map((item) => item.entry.idea.id));
console.log(session.items[0]?.card.prompt);

// The person answers and grades themselves: again, hard, good or easy.
state = scheduler.review(state, "good", now);
({ queue } = answerCurrent(queue, idea.id, "good"));
console.log(state.due, queue.pending.length);
```

## What's in it

| Export | What it does |
| --- | --- |
| `createScheduler` | `review`, `retrievability` and `preview` over FSRS |
| `planSession`, `buildSession` | Picks what is due, limits new ideas and interleaves topics, in a `light` or `deep` pace |
| `learningProgress` | Counts first attempts by form and suggests practice after misses on distinct local days in the same form |
| `planPractice` | Rotates active ideas and cards independently of the review schedule |
| `createQueue`, `answerCurrent`, `reconcileQueue` | Session queue: a failed idea comes back later in the same session |
| `replayReviews`, `stateAfterReview` | Rebuilds the state of an idea from its review history |
| `retention`, `calibration` | How much is remembered, and how well confidence predicts it |
| `streak`, `reviewsByDay` | Streaks and daily counts in the person's time zone |
| `summarizeTopics`, `dueByDay`, `hardestIdeas` | Progress by topic, what is due in the next days, and the ideas that keep failing |

It schedules ideas, not cards: an idea has one state, whichever card was used to ask
about it. `GRADE_LABELS` and error messages are in Spanish.

## License

MIT
