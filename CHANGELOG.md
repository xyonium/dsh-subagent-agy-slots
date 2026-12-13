# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org).

## [0.2.5] - 2026-12-13

Fixes from the audit of the published 0.2.4 artifact.

### Fixed

- Discovery cache invalidation is actually implemented: an authoritative empty listing or a failed
  probe now deletes the cached row, so a slot that logged out (or lost a model) is not served stale
  for the rest of the TTL. (0.2.4 claimed this; the code path was missing.)
- Redaction normalises JSON-escaped quotes before matching and handles quoted `Cookie`/`Set-Cookie`
  keys, so `\"api_key\":\"…\"`, `\"Authorization\":\"…\"` and `{"Cookie": "…"}` no longer leak.
- The plan-mode `extraArgs` guard also catches Go single-dash flags (`-mode`, `-settings`,
  `-dangerously-skip-permissions`), and a plugin-wide `mode: plan` outranks a slot's own mode.
- `cwd` confinement no longer rejects an in-workspace directory named `..dots`, and fails closed when
  the session workspace cannot be resolved instead of silently checking the daemon directory.
- `classifyStderr` no longer reports a CLI usage error as `permission` (the `Usage of agy:` block is
  stripped before matching).
- `slotDefaultsText` mirrors `buildArgs`' effort precedence, so the tool description cannot advertise
  a plugin effort that a slot model overrides.

### Docs

- `allowSlashCommands` documented (default false also disables `agy` skill expansion in print mode),
  the plan-mode troubleshooting row corrected, and the `MODEL_ID` pattern in the changelog aligned
  with the code (custom `agy` model URLs are accepted; leading `-` still rejected).

## [0.2.4] - 2026-12-13

Pre-rollout hardening after a security/operations audit and a documentation audit.

### Security

- A model id is validated (`^[A-Za-z0-9][A-Za-z0-9._:/@-]*$`) and passed as `--model=<id>`, so it can no
  longer smuggle a wrapper control flag (`--shell`, `--slot-login`, `--`) into `agy-acc`'s argv.
- `extraArgs` may not carry `--dangerously-skip-permissions`/`--mode` in plan mode, and a slot or
  plugin configured with `mode: plan` can no longer be overridden by a tool call.
- The `cwd` argument is confined to the host workspace unless `allowExternalCwd: true`.
- Slot ids are validated at config time (no `../x`), and a numeric `defaultSlot` from YAML is accepted.
- `list_antigravity_models` now redacts its stderr sample and probe errors with the same rules as the
  delegation diagnostics; launcher paths are reduced to a basename.
- Redaction covers JSON-quoted and Go-map `Authorization`, `Basic` payloads, cookie headers, JWTs,
  OAuth refresh tokens, `ghp_`/`xox`/`AKIA` shapes, token-only URLs, Windows/`/root` paths, and
  suffixed credential key names (`credentials`, `token_value`, `api_key_v2`).

### Diagnostics

- Terminal errors are classified as `quota` (including "weekly limit"/third-party quota) or `auth`
  as well as `model-selection`, and network/proxy failures get their own hint.
- Auth hints are slot-aware (`agy-acc <slot> login` vs `agy login`); the permission hint understands
  plan mode; process-exit diagnostics carry `slot: <id>`.
- A missing default `agy` now reports the install instructions (the old branch hid them).
- The timeout hint is composed inside the 4096-byte diagnostic bound.

### Fixed

- `agy`'s real `finished_reason` values are honoured: `interrupted` stops as `aborted` and
  `print_timeout` reports a timeout instead of a generic product error.
- A terminal `result` frame larger than the old 1 MiB line cap is parsed (cap raised to 16 MiB, and
  an oversized line is now dropped before parsing rather than after).
- `denied_actions` only fails a completed run, and never in `plan` mode where refusals are expected.
- `classifyStderr` ignores `Usage of agy:` help text and no longer treats a bare `429` inside a Go
  log line as a quota error.
- A slot default model's effort suffix no longer leaks onto a model chosen by the call, and a model
  without effort variants refuses an explicit `effort` before spawn.
- Provider registration and tool registration share one effect, so a failed mount cannot leave
  providers behind; `slot: ""` is rejected consistently with the discovery tool.
- `resolveConfig` ignores non-object `env`/`slots`, validates slot ids, accepts a numeric
  `defaultSlot`, and clamps `disposeGraceMs` below the provider's 32-bit timer limit.
- The discovery cache is invalidated by an authoritative empty/failed probe, and a truncated
  listing is labelled instead of being presented as complete.
- `cwd` confinement resolves against the session working directory (not the daemon's), uses
  `path.relative` (so `/` is handled) and real paths when they exist.
- An effort the cached listing does not advertise is refused before spawn, with the available list.
- `agy models` runs in the system temp directory, and a table header (`ID\tNAME`) is not a model.

### Packaging

- `locale/{en,zh}.json` and an exported `./icon`, so Installed Plugins shows the proper name and art.
- The unused `@deepseek-ai/schemastery` dependency is gone.
- `market/index.json` inlines the icon as a data URI (no `raw.githubusercontent.com` fetch) and lists
  0.2.4.

### Docs

- Corrected the from-zero `gacc` flow (`./gaccounts`, `--accounts`, `agsw new`, `agy-acc login`),
  single-account onboarding, the "enable the bundle before patching" order, and the false
  "Plugins → Add plugin configures the plugin" claim.
- Added upgrade/rollback, a company rollout checklist, and troubleshooting rows for quota,
  model/effort mismatch, launcher-not-found, plan-mode permissions, and silent failures.

## [0.2.3] - 2026-12-12

Follow-up to a real misfire: a session asked slot 7 for `gemini-4-neon` (slot 7 only has
`gemini-4-hydrogen`), the run failed with a bare `product-error`, and the model did not retry.

### Added

- Failure diagnostics now carry the CLI's own error sentence (bounded to 320 characters,
  whitespace collapsed, credential/path redacted — including JSON-quoted keys and
  `Authorization: Basic …` payloads — control and ANSI sequences stripped, truncated by code
  point). A model-selection rejection reads `category: model-selection; slot: 7; detail:
  invalid model selection … Available models: …` instead of a bare `product-error`.
- `classifyTerminalError()` gives model-selection failures their own category and hint
  ("call list_antigravity_models with the slot and retry on a slot that lists it").
- With a slot's listing cached, `antigravity` refuses a `model` that slot does not offer and names
  a configured slot that does, so the retry target is explicit. Matching is by base id, so `X`
  and `X-high` cover one another while `gemini-4` and `gemini-pro-orchestrator` do not match
  `gemini-4-hydrogen` / `orchestrator-neon`. Unqueried sibling slots are reported as "not checked
  yet", never as "does not have it". The check uses live discovery only; the advisory `models`
  config can never reject a call.
- The delegation description states that model ids are account-specific.
- Background failures name the slot (never the synthetic `default` of single-account mode), and
  every diagnostic hint is composed inside the same 4096-byte bound (previously the hint was
  appended after truncation).

## [0.2.2] - 2026-12-11

Regression fixes found by the verification pass on 0.2.1.

### Fixed

- A probe that hits `modelsTimeoutMs` is reported as a timeout again. The 0.2.1
  fix routed the deadline through the abort path, so every timeout surfaced as
  `AbortError` and slots with configured `models` answered "live query failed
  (aborted)".
- A probe abandoned by its last caller leaves the in-flight map before it is
  aborted, so a retry or `refresh: true` arriving while the child is still
  shutting down starts a fresh probe instead of failing with `AbortError`.
- A caller-driven abort settles immediately even when the child never exits;
  teardown no longer waits out the whole timeout before answering.
- A teardown cancellation is re-thrown instead of being answered by the
  configured-models fallback.
- Effort precedence now follows the layer that supplied the model: a
  plugin-wide suffixed `model` no longer overrides an explicit slot `effort`.
- Multi-slot parameter hints no longer claim "agy default" just because
  `defaultSlot` happens to set no defaults; single-account fallbacks and
  delegations never print `slot default`.

### Tests

- 71 total: timeout classification, abort-then-read, teardown with a hung
  child, oversized stdout truncation, per-configuration hints, registration
  rollback, layered effort precedence.

## [0.2.1] - 2026-12-11

Second review round (gemini-4-neon, xhigh) on 0.2.0. Fixes below; the discovery
tool keeps its shape.

### Fixed

- A cancelled `list_antigravity_models` call no longer leaves an orphaned
  `agy models` holding the slot's `agy-acc` lock: the probe stops once its last
  waiter leaves, and plugin teardown aborts every outstanding probe.
- A signalled or non-zero `agy models` exit is never rendered as a live catalog.
  Partial stdout from a failed probe is discarded, and the message reports the
  signal or exit code instead of implying a missing login.
- `modelsTtlMs: 0` really disables caching (and the tool says so); empty and
  truncated listings are no longer cached for ten minutes.
- `--model <base>-<effort>` no longer conflicts with a slot's default `--effort`:
  the suffix becomes `--effort`, and an explicit call `effort` still wins.
- Single-account profiles no longer print `slot default` (a name that cannot be
  passed) and reject an explicit `slot` argument.
- Descriptions: plugin-wide defaults are named in single-account mode,
  `refresh` is documented as requiring `slot` when several slots exist, and a
  sub-minute `modelsTtlMs` is rendered in seconds.
- If the delegation tool fails to register, the discovery tool is unregistered
  too instead of staying orphaned.

### Tests

- 63 total: probe abort/teardown, signalled and partial-failure listings,
  `modelsTtlMs: 0`, effort-suffix argv, single-account scope, registration
  rollback, description caps.

## [0.2.0] - 2026-12-11

### Added

- `list_antigravity_models` discovery tool. The subagent seam carries no model
  catalog (`capabilities` has four booleans and nothing else), so the calling
  model could not learn which model ids an account really runs. The tool mirrors
  the stock `list_subagent_models` shape: no argument summarizes the configured
  slots, `slot` runs `agy models` in that slot's environment, `refresh: true`
  bypasses the cache.
- `agy models` reports effort-suffixed ids (`gemini-4-hydrogen-xhigh`); the tool
  folds them into one row per base model with its available efforts, and keeps
  non-effort family variants (`Orchestrator (Neon)`) as their own rows.
- `slots.<id>.models` and a plugin-wide `models` list: optional, advisory model
  ids advertised in the `model` parameter description (first 12 per slot) and
  used as a fallback when a live probe fails. Never an allow-list.
- Per-slot results are cached for `modelsTtlMs` (10 min) and concurrent probes
  for one slot share a single process.
- The `antigravity` description now names each slot's effective default
  (`model`/`effort`/`mode`, slot value then plugin-wide) and points at the
  discovery tool only when that tool registered successfully.

### Changed

- `modelsTimeoutMs` (60 s) bounds one `agy models` probe; a probe that times out
  terminates the child instead of hanging the tool.

## [0.1.9] - 2026-12-08

### Fixed

- A single stdout line larger than 1 MiB is now dropped as a whole; previously a
  newline arriving in the same chunk could bypass the cap, and a line split
  across chunks could leak its tail into the next frame.
- `flushStdout()` reuses the same line parser, so a trailing `result` or
  `step_update` frame without a final newline is no longer discarded.

### Added

- `test/run-lifecycle.test.js`: fake subprocess handles cover oversized lines,
  unterminated trailing frames, non-zero exit codes, abort, and timeout.

## [0.1.8] - 2026-12-07

### Fixed

- `mode` was accepted by the tool but never reached the provider, so `mode: plan`
  ran with `--dangerously-skip-permissions` and no `--mode plan`. It is now
  validated, forwarded through the activation, and applied to the argv.
- The prompt is passed as `--print=<prompt>`: a prompt starting with `-`
  (Markdown lists, `--help`, …) was parsed as a CLI flag.
- `stdin` is `'ignore'` in print mode; a pipe that nobody drains could raise an
  unhandled `EPIPE` and take the host down.
- A configured launcher that fails to resolve is reported instead of silently
  falling back to `agy` (which dropped slot isolation).
- Single-account mode clears an inherited `AGY_SLOT` (undefined tombstone).
- `settle()` releases the timeout timer and abort listener; `dispose()` no
  longer terminates an exited child, always settles a pending race, and bounds
  its wait for `done`.
- Diagnostics carry `signal:` when a child dies by signal, byte-safe truncation,
  UTF-8-safe stream decoding, and keep the tail (not the head) of stderr.
- Non-string `env` values are dropped; `timeoutMs` is clamped to the timer range;
  `effort`/`mode` are validated; `slots` uses a null-prototype map.
- Tool arguments are type-checked: a numeric `slot` is rejected instead of
  silently falling back to the default slot.

## [0.1.7] - 2026-12-07

### Fixed

- Exit codes were never read: the module looked for `outcome.code`, while the
  subprocess seam reports `outcome.exitCode`, so every diagnostic lost its
  `exitCode` and the 0.1.6 `slot-busy` mapping could not fire. `exitCodeOf()`
  now reads `exitCode` (and still accepts `code`).
- Launcher busy text (`SLOT_BUSY` / `槽位 … 忙` / `并发已满`) is classified as
  `slot-busy` even when no exit code is available.

## [0.1.6] - 2026-12-07

### Added

- `classifyExit()` maps exit code 75 (the launcher's slot-busy signal) to a
  `slot-busy` diagnostic with an actionable hint, instead of a bare
  `process-exit` line. Covered by `test/diagnostics.test.js`.

### Changed

- Default `timeoutMs` raised from 15 to 30 minutes: a build+test delegation
  routinely exceeds 15 minutes, and the stock subagent seam has no timeout at
  all, so a short cap only killed healthy runs. The timeout diagnostic now says
  to raise `timeoutMs` instead of reporting a bare `timeout`.
- Troubleshooting documents `AGY_SLOT_LOCK_PER_SLOT` for running more than one
  `agy` per account slot.

## [0.1.5] - 2026-12-07

### Fixed

- The shipped `cordis.patch.yml` no longer hard-codes a developer machine path
  (`/home/...`) and a two-slot configuration. It now inserts the plugin with
  neutral defaults (`command: agy`, no slots), so a fresh install runs the
  user's own `agy`; machine-specific launcher paths and account slots belong in
  the profile patch, which overrides this layer.

## [0.1.4] - 2026-12-07

### Changed

- Documentation: MCP for `agy` is documented as opt-in (`agy-acc mcp init` +
  `etc/agy-mcp.env`), and the troubleshooting table no longer claims gacc ships
  a default MCP configuration.
- Repository metadata: GitHub description, topics and icon.

## [0.1.3] - 2026-12-07

### Added

- Single-account mode: with no `slots` configured the bundle registers one
  implicit provider (`agy-default`) and never injects `AGY_SLOT`, so the
  `antigravity` tool works with the launcher's default `$HOME` and an omitted
  `slot` argument.
- `test/single-account.test.js`: covers implicit provider registration,
  slot-less delegation, explicit-slot rejection, per-slot `AGY_SLOT`, default-slot
  fallback and the implicit argv.

### Changed

- A profile whose `command` is `agy-acc` while `slots` is empty logs a warning at
  mount time instead of failing on the first delegation.

## [0.1.2] - 2026-12-06

### Changed

- README rewritten around a from-zero flow: install `agy`, create slots with
  [gacc](https://github.com/xyonium/gacc), log in per slot, install the bundle,
  configure the profile patch, delegate.
- Searchable title (`DeepSeek Harness Subagent for Google Antigravity CLI`) and a
  three-bullet value proposition instead of a keyword list.
- Icon (SVG source, 180/512 PNG) and a plugin-market index (format 1).

## [0.1.1] - 2026-12-06

### Fixed

- `repository`, `homepage` and `bugs` now point at the published source
  repository, so npm and directory listings can link package and code.

### Added

- README install section, including the step that selects the bundle in the
  **Plugins** page (installing the package alone does not mount it).

## [0.1.0] - 2026-12-06

### Added

- `antigravity` delegation tool: runs the official Google Antigravity CLI
  (`agy --print --output-format stream-json`) as a one-shot, out-of-process
  subagent, with `slot`, `model`, `effort` and `mode` selectable per call.
- One provider per account slot (`agy-2`, `agy-4`, …) that advertises
  `capabilities.agentOptions`, so the stock activation seam (cards, completion
  notices, `job_kill`) is preserved while model and effort stay per-call.
- `mode: plan` never receives `--dangerously-skip-permissions`.
- Bilingual README, MIT license, no third-party runtime dependencies.
