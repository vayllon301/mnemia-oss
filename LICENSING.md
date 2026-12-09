# Licensing

Copyright (c) 2026 Víctor Fernández Ayllón.

This repository has two licenses. Each package declares its own in
`package.json` and ships its own `LICENSE` file, which is the one that applies
to it.

| Path | License | Why |
| --- | --- | --- |
| `packages/format` | [MIT](LICENSE-MIT) | An open format anyone can read and write. |
| `packages/scheduler` | [MIT](LICENSE-MIT) | Easy to adopt. Same license as ts-fsrs. |
| `packages/mcp-server` | [AGPL-3.0-only](LICENSE-AGPL) | If you modify the server and let others use it over a network, you must offer them your source. |
| Everything else (docs, scripts, configuration) | [MIT](LICENSE-MIT) | |

The MIT packages never depend on the AGPL one, so you can use `format` and
`scheduler` in closed-source software.

Contributions to `packages/mcp-server` need the [CLA](CLA.md). Contributions to
everything else are accepted under the MIT license.
