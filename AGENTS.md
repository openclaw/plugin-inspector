# plugin-inspector agent notes

- Keep this package publishable and dependency-light. Do not add runtime
  dependencies unless they remove real complexity.
- Default checks must stay offline and credential-free.
- Do not publish npm packages without explicit owner approval.
- Preserve stable report field names and finding codes; downstream CI and
  crabpot reports may consume them.
- Treat a package dependency named `openclaw` as a host-linked workspace input,
  not an isolated dependency-install blocker. Keep third-party runtime
  dependencies classified as install/audit blockers.
- When changing plugin-inspector behavior, CLI/package entrypoints, release
  metadata, or the npm package version, update crabpot's
  `@openclaw/plugin-inspector` pin/docs/smoke path as needed and run the
  crabpot plugin-inspector smoke before calling the work done.
- Prefer public OpenClaw plugin contracts over core internals. If target
  OpenClaw source parsing is needed, isolate it behind explicit helpers.

## Pull requests

- **MUST:** Keep **Allow edits from maintainers** enabled for this PR so maintainers
  can help update the branch when needed.

## Source comments

Write first-party source without explanatory comments. Use clear names and control
flow. Cover important invariants with tests.

When removing source comments, preserve legal notices, shebangs, required type
tags, compiler and tooling directives, and comments with a verified external
consumer. Preserve runtime strings, docstrings and fixtures. Leave generated and
vendored code intact. Remove trailing whitespace and redundant blank lines left by
the removed comments.

The coverage tests reject unknown classifier codes and duplicate issue IDs. [Contract coverage tests](test/contract-coverage.test.js)

## Shared Maintainer Skills

Before Crabbox work, read [shared skill installation](.agents/skills/AGENTS.md).
