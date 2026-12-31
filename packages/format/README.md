# `@silgori/format`

The open format of [Silgori](https://github.com/vayllon301/silgori-oss): Zod
schemas and TypeScript types for spaced-repetition ideas, and a portable file to
share them.

From the public repository root, run `pnpm install --frozen-lockfile` and
`pnpm pack:all`. In your own project, install the resulting local packages
from the same build:

```bash
npm install /path/to/silgori-oss/artifacts/silgori-format-*.tgz
```

ESM, with types included. It has no Node-specific code, so it also runs in the browser.

## Model

- **`Notebook`**: a person's private container of ideas.
- **`Idea`**: one thing to remember, with a `rubric` (the key points of a correct
  answer), `topics`, `links` to other ideas and one or more cards.
- **`Card`**: one way to ask about an idea. Its `form` is `recall`, `explain`,
  `apply`, `connect` or `tell`.
- **`Review`**: one answer, with a `grade` (`again`, `hard`, `good`, `easy`).
  For `again`, the learner can optionally select a `failureReason` from
  `forgot`, `confused`, `could_not_apply`, `did_not_understand` or `unclear_card`.
  The scheduler uses the grade to update the interval. The reason is private review history.
- **`CollectionFile`**: a set of ideas to share, without anyone's progress.

## Example

```ts
import { createCollectionFile, Idea, parseCollectionFile } from "@silgori/format";

const idea = Idea.parse({
  id: "atp",
  notebookId: "biology",
  title: "Mitochondria produce ATP",
  rubric: ["They produce ATP", "Through cellular respiration"],
  topics: ["cell"],
  cards: [{ id: "atp-1", form: "recall", prompt: "What do mitochondria produce?", answer: "ATP" }],
  createdAt: "2026-01-01T09:00:00Z",
});

const file = createCollectionFile(
  { id: "cells", title: "Cells", language: "en", license: "CC-BY-4.0", version: 1, createdAt: "2026-01-01T09:00:00Z" },
  [idea],
);

// Throws a ZodError if the file is not valid.
const { ideas } = parseCollectionFile(JSON.parse(JSON.stringify(file)));
console.log(ideas[0]?.title);
```

`language` is a BCP 47 code. It defaults to `"en"`, so set it if your content is in
another language. Files written by Silgori always carry it. Validation messages are in
English.

A collection file carries `format: "silgori.collection"` and a `version`
(`FORMAT_VERSION`). Files with a different version are rejected. The version only goes
up when an older reader could no longer read the file (adding an optional field does
not change it), and readers keep accepting every version from 2 onward.

## License

MIT
