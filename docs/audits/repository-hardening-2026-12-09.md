# Contact Form repository hardening

The portable Kujo CMS plugin serves a browser form, a SQLite-backed moderation API, and an optional notification webhook. Audit base was `main` at `5ef2ef020106ecf05a9c907f1ec55d89845d988b`. Verified code commit is `492bedf2e8d47338b5abb80b60f32e9360f807e6`. Node.js 26.12.1 supplies HTTP, Fetch, and SQLite. Packaging uses Info-ZIP.

| ID | Priority | Area | Evidence | Action | Status |
| --- | --- | --- | --- | --- | --- |
| CF-01 | P2 | CLI failure semantics | The final branch of src/cli.mjs printed usage and exited successfully for unknown commands. Automation could treat a misspelled command as success. | Report the unknown command and usage on stderr, return exit status 1, and test help and invalid invocation without a server. | Fixed |

The review covered server routing and request parsing, CORS and bearer authorization, the rate limiter, SQLite statements and shutdown, notification bounds, browser and CLI entry points, the package manifest, and archive staging. The previous commits already bound request size, notification concurrency, and notification duration. Package creation stages an explicit allowlist and renames the completed archive. There are no model calls, model context budgets, or runtime npm dependencies. The lightweight CLI suite is the regression gate. Performance, memory, and output size were not benchmarked because this change affects only command dispatch diagnostics.

Supported commands, environment variables, wire schemas, storage formats, and downstream integration contracts are unchanged. Help exits successfully and writes to stdout. An unknown command now exits 1 with diagnostics on stderr. No cross-repository changes are required. Live notification delivery and deployments were outside local verification.

| Verification | Before | After |
| --- | --- | --- |
| npm test | Passed, 8 tests | Passed, 10 tests |
| npm run package | Passed | Passed |
| git diff --check | Clean checkout | Passed |
