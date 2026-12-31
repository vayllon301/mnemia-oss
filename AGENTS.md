# Silgori OSS

- This folder must work on its own: no dependencies outside `packages/`.
- `format` and `scheduler` (MIT) never depend on `mcp-server` (AGPL). See LICENSING.md.
- FSRS stays unmodified (target retention 0.90). The learning layer only returns a grade per review.
- The MCP server uses stdout for the protocol: log with `console.error`. Its texts are in English.
- The three packages and `SERVER_VERSION` share one version, bumped only in the release commit. `FORMAT_VERSION` goes up only when older readers can no longer read the file.
- Update `README.es.md` with `README.md`.
- Check with `pnpm build`, `pnpm typecheck` and `pnpm test`.
