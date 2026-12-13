# DeepSeek Harness Subagent for Google Antigravity CLI

`dsh-subagent-agy-slots` · [中文](README.zh.md) · MIT · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) bundle

Run the official Google Antigravity CLI (`agy`) as a DeepSeek Harness subagent whose account `slot`,
`model`, reasoning `effort` and `mode` you choose **on every call**. Works with a single `agy` login
out of the box; pair it with [gacc](https://github.com/xyonium/gacc) when you want real per-account
slots, each with its own `$HOME` and egress.

- **Per-call routing** — the stock `dsh-tool-subagent` binds one provider to one fixed model; this
  bundle registers one delegation tool, `antigravity`, that picks the account, model, effort and
  mode per delegation, plus `list_antigravity_models` for live route discovery.
- **Isolated account slots** — slot = its own `$HOME` = its own `agy` login (and, with gacc, its own
  egress IP). No `--profile` hack, no shared credential file.
- **Native lifecycle, read-only guard** — subagent cards, completion notices, `list_agents` and
  `job_kill` are the stock ones, and `mode: plan` never receives `--dangerously-skip-permissions`.

---

## Quick start from zero

You need Node 22+, a Google account with Antigravity access, and Linux (the `gacc` slot manager
needs Debian/Ubuntu `dpkg` + `flock`). macOS works for the single-account path only.

### 1. Install the Antigravity CLI

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy --version
```

`agy` keeps its credential in the OS keyring, or in
`$HOME/.gemini/antigravity-cli/antigravity-oauth-token` when no keyring is available.

### 2. Create account slots (optional, recommended)

One slot = one `$HOME` = one `agy` login. That is the only isolation `agy` has: issues
[#155](https://github.com/google-antigravity/antigravity-cli/issues/155) and
[#381](https://github.com/google-antigravity/antigravity-cli/issues/381) are still open, and there is
no `--profile` flag.

[gacc](https://github.com/xyonium/gacc) manages the slots, the per-account browser profile and the
per-account egress for you:

```bash
git clone https://github.com/xyonium/gacc && cd gacc
bash deploy-gacc.sh --accounts 2 --proxy-mode direct   # installs into ./gaccounts
cd gaccounts

./bin/gacc 1                   # sign in to Google in account 1's browser profile
./bin/agsw new 2               # create an empty slot 2
./bin/agy-acc list             # slots + login state
```

> The deploy script writes `./gaccounts` (not `gacc-install/`). On a headless machine add
> `--no-smoke`, or its smoke test will try to open a browser window. `agsw login N` launches the
> Antigravity **GUI** in slot N; for the CLI only, use `agsw new N` and then `agy-acc N login`.

Skip this step if one account is enough — then use `command: agy` in step 5 instead of `agy-acc`.

### 3. Log in to each slot

`agy` does **not** reuse the GUI's `~/.gemini/oauth_creds.json`; the CLI has its own credential file.
Log in once per slot:

```bash
./bin/agy-acc 2 login          # interactive: open the printed URL, paste the code back
./bin/agy-acc 2 usage          # prints the weekly / 5-hour quota → login worked
./bin/agy-acc 2 --check        # HOME, egress port, login state, MCP config — one screen
```

> Run these from a normal shell, not from inside a running slot: `usage`/`models` take the slot
> lock and fail after 5 s with "slot busy" while another `agy` holds it (`AGY_SLOT_LOCK_WAIT_META`).

`usage` failing with `Please sign in` means the CLI token is missing (logging in to the Antigravity
GUI is not enough). Single-account users skip the slots and run `agy login` once instead.

### 4. Install this bundle

```bash
dsh plugin --profile web add dsh-subagent-agy-slots
```

Then open **Plugins** in the DSH Web UI and enable `dsh-subagent-agy-slots`. `dsh plugin` is a pnpm
façade; selecting the bundle is a separate step (the Plugins page, or `plugin_manager`'s
`install_bundle`).

### 5. Point the plugin at your launcher

First enable the bundle (step 4), then add this override to the profile patch
(`~/.dsh/profiles/<profile>/cordis.patch.yml`) and open a **new session** — the Web UI's
**Plugins → Add plugin** flow only installs bundles, it cannot edit plugin config:

```yaml
- id: subagent-agy
  name: 'dsh-subagent-agy-slots'
  config:
    command: /home/you/gaccounts/bin/agy-acc      # or just `agy` for a single account
    defaultSlot: "2"
    slots:
      "2": { model: gemini-4-hydrogen, effort: medium }
      "3": { model: gemini-4-hydrogen, effort: high }   # create it with `./bin/agsw new 3`
```

Each key under `slots` becomes a provider (`agy-2`, `agy-4`, …) and must exist as a slot in
`agy-acc` (i.e. under `$AGSW_HOME/slots/<key>`). With `command: agy`, the keys only name providers —
every call hits the same account.

`models` is optional: it pre-announces ids in the `model` parameter description and is used as a
fallback when a live probe fails. Leave it out and call `list_antigravity_models` (see *Model
discovery*) to read the real list from the account instead.

**Single account? Skip `slots` entirely.** The bundle then registers one implicit provider
(`agy-default`) and never sets `AGY_SLOT`, so the tool works with no `slot` argument:

```yaml
- id: subagent-agy
  name: 'dsh-subagent-agy-slots'
  config:
    command: agy
```

> `agy-acc` needs `AGY_SLOT`, so an empty `slots` map plus `command: agy-acc` is a misconfiguration —
> the bundle logs a warning instead of failing silently at the first delegation.

### 6. Delegate a task

The model now sees two tools — `antigravity` for delegations and `list_antigravity_models` for
per-slot route discovery. Start with a delegation:

```json
{
  "name": "antigravity",
  "arguments": {
    "description": "Audit the migration",
    "prompt": "Read docs/migration.md and list every step that can lose data. Do not edit files.",
    "slot": "2",
    "model": "gemini-4-hydrogen",
    "effort": "high",
    "mode": "plan"
  }
}
```

The tool returns immediately with an activation name; the final answer arrives as a subagent
completion notice, exactly like `subagent_codex` / `subagent_claude_code`.

---

### 7. Upgrade and roll back

HMR reloads **configuration**, not a replaced package: after `dsh plugin ... add <new version>` the
running host keeps executing the old module until you either restart DSH or toggle the bundle
**Off → On** in **Plugins → Installed**. Open a new session afterwards.

```bash
# upgrade
dsh plugin --profile web add dsh-subagent-agy-slots@0.2.4
# then: restart DSH, or Plugins → Installed → toggle the bundle Off and On

# roll back to the previous release (config in cordis.patch.yml is preserved)
dsh plugin --profile web add dsh-subagent-agy-slots@0.2.3
# restart / toggle again
```

## Configuration reference

| Key | Default | Meaning |
|---|---|---|
| `command` | — | Executable that starts `agy`. Use `agy-acc` to get slots, per-account egress and MCP sync; use `agy` for a single account. |
| `defaultSlot` | first slot | Slot used when a call omits `slot`. |
| `slots` | `{}` | `{ "<slot>": { model?, effort?, mode?, models?, env? } }`. Each key registers one provider. Empty means single account: one implicit `agy-default` provider and no `AGY_SLOT` injected. |
| `slots.<id>.models` / `models` | `[]` | Optional model ids to advertise for a slot (per-slot wins over plugin-wide). Advisory only: it feeds the tool description and is never an allow-list. |
| `modelsTimeoutMs` | `60000` | Deadline for one `agy models` discovery probe. |
| `modelsTtlMs` | `600000` | How long a discovered model list stays cached (10 min). `0` disables caching. |
| `model` / `effort` / `mode` | — | Plugin-wide fallbacks, used when neither the call nor the slot sets them. |
| `skipPermissions` | `true` | Adds `--dangerously-skip-permissions` — except in `plan` mode, which never gets it. |
| `timeoutMs` | `1800000` | Hard limit for one delegation (30 min). Raise it for build+test tasks. |
| `sandbox` | `false` | Passes `--sandbox` to `agy`. |
| `allowExternalCwd` | `false` | The `cwd` argument must stay inside the session workspace; set this only to allow another tree. |
| `allowSlashCommands` | `false` | By default `--disable-slash-commands` is passed, so a prompt beginning with `/` is text (this also stops `agy` skill expansion in print mode). |
| `extraArgs` | `[]` | Appended to the `agy` argv. |
| `env` / `slots.<id>.env` | `{}` | Extra environment for every child (per-slot merges over plugin-wide). Use it for `AGY_SLOT_LOCK_PER_SLOT`, `AGY_SLOT_LOCK_WAIT`, `AGY_NO_PROXY_EXTRA`. |
| `disposeGraceMs` | `5000` | Grace period for the SIGTERM→SIGKILL ladder when a run is cancelled. |
| `providerPrefix` | `agy` | Provider names become `${prefix}-${slot}`. |

`agy-acc` is driven by `AGY_SLOT`; the plugin sets it per provider. Slot `N` maps to
`$AGSW_HOME/slots/N/home` and, when gacc's relay is running, to that account's egress port.

## Tool arguments

| Argument | Required | Notes |
|---|---|---|
| `description` | ✅ | 3–5 words, shown on the subagent card. |
| `prompt` | ✅ | The child cannot see the parent conversation — put everything in here. |
| `slot` | — | Must be a configured slot. Omit it entirely when the profile configures no slots. |
| `model` | — | Passed as `--model` (e.g. `gemini-4-hydrogen`; Pro/Ultra accounts also see `claude-opus-5-5`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-pro-orchestrator`). Call `list_antigravity_models` to see the exact ids one slot can run. |
| `effort` | — | `low` / `medium` / `high` / `xhigh` / `max`, passed as `--effort`. |
| `mode` | — | `accept-edits` / `auto` / `plan`. `plan` is read-only. |
| `cwd` | — | Child working directory; relative paths resolve against the parent's. |

## Model discovery

A DeepSeek Harness subagent provider advertises only four capability flags — the seam has no
model catalog — so a calling model cannot know which model ids an account can actually run.
The bundle therefore registers a second tool, `list_antigravity_models`:

| Call | Result |
|---|---|
| `{}` | With several slots configured: one line per slot (its effective default `model`/`effort`/`mode` and whether a listing is cached). With zero or one slot there is nothing to summarize, so it queries that account directly. |
| `{ "slot": "9" }` | Runs `agy models` inside that slot (cached 10 min) and folds the result into base model → available efforts. |
| `{ "slot": "9", "refresh": true }` | Bypasses the cache and asks `agy` again. |

`agy models` lists concrete ids such as `gemini-4-hydrogen-xhigh`; the tool folds those back
into `gemini-4-hydrogen — Gemini 4 Hydrogen — effort: low | medium | high | xhigh`, because a
delegation takes a base id plus `effort`. Family variants that are not efforts (`Orchestrator (Neon)`) keep
their own row. Both spellings work when delegating:

```jsonc
{ "model": "gemini-4-hydrogen", "effort": "xhigh" }
{ "model": "gemini-4-hydrogen-xhigh" }
```

This mirrors the stock `list_subagent_models` tool that DeepSeek Harness registers for its own
subagent delegation (`modelDiscovery: true`) — the seam offers no provider-level model list.

Once a slot's listing is in the cache, `antigravity` refuses a `model` that slot does not offer and
names a slot that does:

```
antigravity: slot "7" does not offer model "gemini-4-neon" (it lists: gemini-4-hydrogen-low, …).
Slot "9" lists it — retry with that slot.
```

A CLI-side rejection is also reported with the CLI's own sentence (`invalid model selection …
Available models: …`) instead of a bare category, so a failed delegation says what to fix.

## How it works

```
antigravity tool
  └─ ctx.subagents.startActivation({ provider: "agy-<slot>", agentOptions: { model, reasoningEffort } })
       └─ provider (capabilities.agentOptions = true)
            └─ spawn: <command> --print=<prompt> --output-format stream-json --model … --effort … --mode …
                 └─ agy runs its own agent loop, tools, MCP servers and skills
```

The official delegation tool is not used on purpose: it treats `provider`/`model` as an **LLM route**
and runs `preflightChildLlmRoute` before delegating, which an external CLI backend cannot satisfy.
Calling `startActivation` directly skips that preflight while keeping every subagent feature.

## Why not the stock tool

- `agentOptions` is rejected by `dsh-subagent-codex`-style providers and is off by default for
  CLI-backed ones — one instance, one model, forever.
- Turning on `modelSelection` makes the stock tool validate `provider`/`model` against the LLM
  router and its allow-list; `antigravity` is not an LLM provider, so the call fails before it starts.
- Registering a fake LLM provider to pass that check pollutes the model picker and the route
  allow-list — not worth it for a per-call knob.

Two tools — `antigravity` for delegations and `list_antigravity_models` for discovery — are the
smallest surface that keeps the seam intact.

## Terms, safety, concurrency

The current Antigravity terms (§6) permit *"calling it as a tool or subagent from another harness"*
and *"using the Antigravity CLI in headless mode"*, while forbidding OAuth credentials used outside
the official runtime, the harness used as a **raw model proxy**, and sharing/pooling entitlements
across users. The [FAQ](https://antigravity.google/docs/faq/) says the same about `agy -p`.

Practical consequences:

- **One human, one account per slot.** Do not rotate a pool of accounts behind one endpoint.
- **Keep it a real agent run.** No prompt scrubbing, no UA spoofing, no pretending to be the IDE.
- **Concurrency is a quota question, not a permission one.** No official document states a
  concurrency limit; several parallel `agy` processes simply drain the 5-hour/weekly quota faster and
  look like automation. `agy-acc` serialises one slot with `flock` (`AGY_SLOT_LOCK_WAIT`, default 300 s).
- **No warranty.** You are responsible for how your account is used.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Please sign in` from `agy` | GUI login is not reused; run `agy-acc <slot> login`. |
| Tool never appears | The bundle is installed but not selected — enable it in **Plugins**, then open a new session. |
| `unknown slot` from the tool | The `slot` argument is not a key under `slots`. |
| `agy-acc` refuses to start: no slot | `command` is `agy-acc` but `slots` is empty — add a slot, or point `command` at `agy`. |
| MCP tools missing inside the child | MCP is opt-in in gacc: `agy-acc mcp init`, fill `etc/agy-mcp.env`, then `agy-acc mcp sync all`. Internal hosts must bypass the relay via `NO_PROXY`. |
| `agy` hangs behind a proxy | `agy` is Go: it accepts `socks5://` but not `socks5h://`. |
| Slot "busy" for minutes | One `agy` per slot by default: set `AGY_SLOT_LOCK_PER_SLOT=2..N` (gacc) to allow concurrent runs on one account, or add another slot. The failure now arrives as `category: slot-busy`, not a bare process exit. |
| `agy-acc N usage` exits 75 with "busy" | the slot is running a task; read-only queries wait `AGY_SLOT_LOCK_WAIT_META` (5 s) only. |
| `category: quota` / "Third-party quota reached" | Claude/third-party models have their own pool. Check `agy-acc <slot> usage`; switch to a Gemini model or another slot, or wait for the reset. |
| `category: model-selection` | That account does not offer the model/effort. Call `list_antigravity_models` for the slot and retry with a listed id. |
| `antigravity: slot "X" does not offer model "Y"` | Preflight refused before spawning. The message names the slot that does list it — retry with that `slot`. |
| Launcher not found / `command` not executable | Install `agy` (`curl -fsSL https://antigravity.google/cli/install.sh | bash`), verify `agy --version`, then **reload the profile** — resolution happens at mount time. |
| `category: permission` with `deniedActions` | Plan mode is read-only and never gets `--dangerously-skip-permissions`; use `mode: accept-edits` or `auto` when the child must change files. A completed plan run that merely refused a write is not an error. |
| A run failed but the child printed nothing | The diagnostic now carries the CLI's own sentence (`detail: …`) and the slot; read it before retrying. |

## Company rollout checklist

- **Prefer single-account mode per engineer** (`command: agy`, no `slots`). Slots isolate accounts, not
  security: every slot runs as the same OS user, so a child with `--dangerously-skip-permissions`
  can read other slots' OAuth tokens and MCP secrets. Multi-account pooling also runs into Google's
  no-credential-pooling rules — keep one account per person.
- **`skipPermissions` defaults to `true`** because a headless child cannot answer permission
  prompts. Treat that as "the child may edit the workspace and run commands". Use `sandbox: true`,
  a container, or a disposable checkout for untrusted repositories.
- **Read-only work**: pass `mode: "plan"`, or pin `mode: plan` in the slot/plugin config — a pinned
  plan mode cannot be overridden by a tool call.
- **`cwd` is confined** to the host workspace unless `allowExternalCwd: true`; the child never gets to
  wander into `/etc` or another slot's home through this argument.
- **Quota is per account and per model family.** `list_antigravity_models` lists what the account
  *offers*, not what still has quota (Gemini and Claude buckets drain separately).
- **Upgrades need a restart or a bundle Off→On toggle** — see *Upgrade and roll back*.
- **Review the diagnostics you will see in week one**: `category: quota`, `model-selection`,
  `slot-busy`, `network`, `auth`. Each carries a `slot:` label and the CLI's own sentence.

## Related

- [gacc](https://github.com/xyonium/gacc) — per-account browser profiles, slots and egress relays.
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — the host.
- [Antigravity CLI docs](https://antigravity.google/docs/cli/) — headless mode, MCP, skills.

## License

MIT. `lib/run.js` and `lib/resolve.js` are derived from `dsh-subagent-antigravity` (MIT).
