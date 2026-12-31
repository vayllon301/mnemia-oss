# Silgori OSS

English · [Español](README.es.md)

The open core of Silgori: spaced repetition connected to your AI over MCP. Your
assistant proposes the ideas worth remembering from a conversation, you accept
or discard each one, and [FSRS](https://github.com/open-spaced-repetition/ts-fsrs)
decides when you review them.

| Package | What it is | License |
| --- | --- | --- |
| [`@silgori/mcp-server`](packages/mcp-server) | Self-hosted MCP server for Claude, ChatGPT, Gemini and other MCP clients | AGPL-3.0-only |
| [`@silgori/scheduler`](packages/scheduler) | FSRS per idea, plus session planning: interleaving, in-session relearning, retention, calibration and streaks | MIT |
| [`@silgori/format`](packages/format) | Open format: Zod schemas for notebooks, ideas, cards and portable collections | MIT |

## Try the MCP server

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

Then ask your assistant to save what you just learned to Silgori, and accept the
ideas you want to keep. They can be reviewed from the next day: until then, a new
install has nothing to review, and the session says when the first accepted idea
is due.

The server's tool descriptions and messages are in English, because the assistant
is the one who reads them. It is told to talk to you in your language and to write
your ideas in the language of each notebook, which can be any.

## Build on it

From the public repository root, run `pnpm install --frozen-lockfile` and
`pnpm pack:all`. In your own project, install the resulting local packages
from the same build:

```bash
npm install /path/to/silgori-oss/artifacts/silgori-format-*.tgz /path/to/silgori-oss/artifacts/silgori-scheduler-*.tgz
```

The [scheduler README](packages/scheduler#readme) has a complete example. To
run the MCP tools on your own database, implement the
[`Store` interface](packages/mcp-server#use-your-own-storage).

## Model

A **notebook** holds **ideas**. Each idea has a rubric (the key points of a
correct answer), topics, links to other ideas (prerequisite, contrast, related)
and one or more **cards**, each in a form (recall, explain, apply, connect,
tell). The idea is scheduled, not the card: progress is tracked once per idea,
however it is asked. A **collection** is a file of ideas to share, without
progress.

## Develop

```bash
corepack enable   # pnpm 10
pnpm install
pnpm build
pnpm test
```

Issues and pull requests are welcome, in English or Spanish. See
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

`format` and `scheduler` are MIT. `mcp-server` is AGPL-3.0-only. See
[LICENSING.md](LICENSING.md).
