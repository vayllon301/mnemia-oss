# Mnemia OSS

English · [Español](README.es.md)

The open core of Mnemia: spaced repetition connected to your AI over MCP. Your
assistant proposes the ideas worth remembering from a conversation, you accept
or discard each one, and [FSRS](https://github.com/open-spaced-repetition/ts-fsrs)
decides when you review them.

| Package | What it is | License |
| --- | --- | --- |
| [`@mnemia/mcp-server`](packages/mcp-server) | Self-hosted MCP server for Claude, ChatGPT, Gemini and other MCP clients | AGPL-3.0-only |
| [`@mnemia/scheduler`](packages/scheduler) | FSRS per idea, plus session planning: interleaving, in-session relearning, retention, calibration and streaks | MIT |
| [`@mnemia/format`](packages/format) | Open format: Zod schemas for notebooks, ideas, cards and portable collections | MIT |

## Try the MCP server

You need Node 22.13 or later. With Claude Code:

```bash
claude mcp add mnemia -- npx -y @mnemia/mcp-server
```

With Claude Desktop, add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mnemia": {
      "command": "npx",
      "args": ["-y", "@mnemia/mcp-server"]
    }
  }
}
```

Then ask your assistant to save what you just learned to Mnemia, and accept the
ideas you want to keep. They can be reviewed from the next day: until then, a new
install has nothing to review, and the session says when the first accepted idea
is due.

The server's tool descriptions and messages are in English, because the assistant
is the one who reads them. It is told to talk to you in your language and to write
your ideas in the language of each notebook, which can be any.

## Build on it

```bash
npm install @mnemia/scheduler @mnemia/format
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
