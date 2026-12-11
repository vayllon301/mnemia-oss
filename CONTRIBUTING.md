# Contributing

Thanks for helping. Issues and pull requests are welcome in English or Spanish.

- **How merging works.** This repository is published from a larger one, and
  `main` here is overwritten from there. Open your pull request here as usual.
  When it is accepted, the maintainer applies it upstream and it appears here
  with you as the author, so the pull request is closed rather than merged.
- **Before you submit.** Run `pnpm build && pnpm typecheck && pnpm test`.
- **Licenses.** Contributions to `packages/mcp-server` need the [CLA](CLA.md):
  you accept it with one sentence in your first pull request. Everything else is
  accepted under the MIT license. See [LICENSING.md](LICENSING.md).
- **Scheduling changes.** FSRS stays unmodified: the learning layer decides what
  to ask and how, never the intervals. If a rule is a hypothesis without data
  behind it, say so in the code.

## Releases

The three packages share one version, which is also `SERVER_VERSION` in
`packages/mcp-server/src/server.ts`. It changes only in the release commit:
before 1.0, the minor number goes up for new or incompatible changes and the patch
number for fixes only. Pushing the tag `v<version>` to this
repository runs `.github/workflows/release.yml`, which tests the packages and
publishes them to npm.
