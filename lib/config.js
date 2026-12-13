/**
 * Configuration for the Antigravity (agy) subagent provider family.
 *
 * One profile mounts this plugin once; it registers one subagent provider per
 * configured account slot, so the model-facing tool can pick a slot per call
 * while every request still runs through DSH's `ctx.subagents` activation seam.
 */

/** Provider names are `${providerPrefix}-${slot}`; the tool maps slot -> provider. */
export const DEFAULT_PROVIDER_PREFIX = 'agy'

/** Effort ids accepted by the CLI's `--effort` flag. */
export const EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

/** Execution modes accepted by the CLI's `--mode` flag. */
export const MODES = Object.freeze(['accept-edits', 'auto', 'plan'])

/** Model ids are argv values; never let one look like a flag. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/

/** Flags that would defeat a read-only `plan` run if smuggled through `extraArgs`. */
const PLAN_FORBIDDEN = /^-{1,2}(?:dangerously-skip-permissions|mode|settings)(?:=|$)/

export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000
export const DEFAULT_DISPOSE_GRACE_MS = 5000
/** `agy models` is a network probe; 60 s covers a cold relay. */
export const DEFAULT_MODELS_TIMEOUT_MS = 60 * 1000
/** How long a slot's discovered model list stays usable. */
export const DEFAULT_MODELS_TTL_MS = 10 * 60 * 1000

/** A slot id names a directory under $AGSW_HOME/slots; keep it a plain token. */
const SLOT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Keep string values (and undefined tombstones); drop numbers/objects that would crash spawn. */
function stringEnv(raw) {
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' || value === undefined) out[key] = value
  }
  return out
}

/** Coerce to a trimmed non-empty string, else ''. */
function str(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Keep the non-empty strings of an optional list, deduplicated, in order. */
function strArray(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  for (const entry of value) {
    const id = str(entry)
    if (id !== '') seen.add(id)
  }
  return [...seen]
}

/** Normalise the raw profile config into the shape the providers consume. */
export function resolveConfig(raw = {}) {
  const source = raw ?? {}
  const slots = Object.create(null)
  const rawSlots = source.slots !== null && typeof source.slots === 'object' && !Array.isArray(source.slots)
    ? source.slots
    : {}
  for (const [key, value] of Object.entries(rawSlots)) {
    const slot = str(key)
    if (slot === '') continue
    if (!SLOT_ID.test(slot)) {
      throw new Error(`subagent-agy: slot id "${slot}" must match ${SLOT_ID}`)
    }
    const entry = value ?? {}
    slots[slot] = {
      model: str(entry.model),
      effort: str(entry.effort),
      mode: str(entry.mode),
      // Optional advertisement: what this account can run. Never a restriction;
      // live discovery through `agy models` stays authoritative.
      models: strArray(entry.models),
      env: stringEnv(entry.env),
    }
  }
  const slotIds = Object.keys(slots)
  // YAML may hand us `defaultSlot: 9`; accept a finite integer as text.
  const rawDefault = typeof source.defaultSlot === 'number' && Number.isFinite(source.defaultSlot)
    ? String(source.defaultSlot)
    : source.defaultSlot
  const defaultSlot = str(rawDefault) || slotIds[0] || ''
  return {
    providerPrefix: str(source.providerPrefix) || DEFAULT_PROVIDER_PREFIX,
    command: str(source.command),
    slots,
    slotIds,
    defaultSlot,
    model: str(source.model),
    effort: str(source.effort),
    mode: str(source.mode),
    models: strArray(source.models),
    skipPermissions: source.skipPermissions !== false,
    sandbox: source.sandbox === true,
    allowExternalCwd: source.allowExternalCwd === true,
    allowSlashCommands: source.allowSlashCommands === true,
    // setTimeout stores a signed 32-bit delay; anything larger silently becomes 1 ms.
    timeoutMs: Math.min(
      Number.isFinite(source.timeoutMs) && source.timeoutMs > 0 ? source.timeoutMs : DEFAULT_TIMEOUT_MS,
      2_147_483_647,
    ),
    disposeGraceMs: Math.min(
      Number.isFinite(source.disposeGraceMs) && source.disposeGraceMs > 0
        ? source.disposeGraceMs
        : DEFAULT_DISPOSE_GRACE_MS,
      2_147_481_647,
    ),
    modelsTimeoutMs:
      Number.isFinite(source.modelsTimeoutMs) && source.modelsTimeoutMs > 0
        ? Math.min(source.modelsTimeoutMs, 2_147_483_647)
        : DEFAULT_MODELS_TIMEOUT_MS,
    modelsTtlMs:
      Number.isFinite(source.modelsTtlMs) && source.modelsTtlMs >= 0
        ? Math.min(source.modelsTtlMs, 2_147_483_647)
        : DEFAULT_MODELS_TTL_MS,
    env: stringEnv(source.env),
    extraArgs: Array.isArray(source.extraArgs) ? source.extraArgs.filter(arg => typeof arg === 'string') : [],
  }
}

/**
 * Effort named by an effort-suffixed model id, if any.
 *
 * `agy models` advertises ids such as `gemini-4-hydrogen-xhigh`; accepting those
 * as a `model` keeps the discovery answer usable, and the matched suffix becomes
 * the effort instead of fighting a configured default.
 *
 * @param model - resolved model id.
 * @returns the trailing effort id, or undefined.
 */
export function effortSuffixOf(model) {
  const value = str(model)
  if (value === '') return undefined
  const effort = EFFORTS.find(candidate => {
    const suffix = `-${candidate}`
    return value.length > suffix.length && value.toLowerCase().endsWith(suffix)
  })
  return effort
}

/** Drop a trailing effort from a model id (the caller passes it as `--effort`). */
export function stripEffortSuffix(model) {
  const value = str(model)
  const suffix = effortSuffixOf(value)
  return suffix === undefined ? value : value.slice(0, value.length - suffix.length - 1)
}

/**
 * Build the CLI argument vector for one delegation.
 *
 * The prompt travels as a single argv element, so no shell quoting or injection
 * surface exists. Model and effort are resolved per call: explicit call values
 * win over the slot defaults, which win over the plugin defaults.
 *
 * @param config - resolved profile config.
 * @param slot - slot id this provider instance is bound to.
 * @param prompt - task text handed to the child.
 * @param overrides - per-call model/effort/mode.
 * @returns argv for the agy launcher, excluding the executable itself.
 */
export function buildArgs(config, slot, prompt, overrides = {}) {
  const slotConfig = config.slots[slot] ?? { model: '', effort: '', mode: '' }
  const mode = str(overrides.mode) || slotConfig.mode || config.mode
  if (mode !== '' && !MODES.includes(mode)) {
    throw new Error(`mode "${mode}" is not one of ${MODES.join(', ')}`)
  }
  const callModel = str(overrides.model)
  const slotModel = str(slotConfig.model)
  const globalModel = str(config.model)
  const selected = callModel || slotModel || globalModel
  const model = stripEffortSuffix(selected)
  if (model !== '' && !MODEL_ID.test(model)) {
    throw new Error(`model "${selected}" is not a valid model id`)
  }
  // A read-only policy must not be overridden by the caller; a plugin-wide
  // `plan` outranks a slot's own mode.
  const lockedPlan = config.mode === 'plan' || slotConfig.mode === 'plan'
  const effectiveMode = config.mode === 'plan' ? 'plan' : mode
  if (effectiveMode === 'plan') {
    const smuggled = config.extraArgs.find(arg => PLAN_FORBIDDEN.test(arg))
    if (smuggled !== undefined) throw new Error(`extraArgs may not carry "${smuggled}" in plan mode`)
  }
  if (lockedPlan && str(overrides.mode) !== '' && str(overrides.mode) !== 'plan') {
    throw new Error(`mode "${str(overrides.mode)}" is not allowed: this slot runs in plan mode`)
  }
  // An effort belongs to the layer that supplied the model. A call model only
  // inherits its own suffix; slot/plugin defaults must not leak onto it (agy
  // rejects an effort a model does not support, e.g. orchestrator + medium).
  const explicit = str(overrides.effort)
  const effort = explicit !== ''
    ? explicit
    : callModel !== ''
      ? (effortSuffixOf(callModel) ?? '')
      : slotModel !== ''
        ? (str(slotConfig.effort) || effortSuffixOf(slotModel) || '')
        : (str(slotConfig.effort) || str(config.effort) || effortSuffixOf(globalModel) || '')
  // `--print=<prompt>` binds the value explicitly: a prompt starting with `-`
  // (e.g. a Markdown list) would otherwise be parsed as a CLI flag.
  const args = [`--print=${prompt}`, '--output-format', 'stream-json']
  // A prompt beginning with `/` would otherwise run an agy slash command.
  if (config.allowSlashCommands !== true) args.push('--disable-slash-commands')
  if (effort !== '' && !EFFORTS.includes(effort)) {
    throw new Error(`effort "${effort}" is not one of ${EFFORTS.join(', ')}`)
  }
  // `--flag=value` keeps a model id from ever being read as a separate token by
  // a wrapper that scans argv (agy-acc has its own control flags).
  if (model !== '') args.push(`--model=${model}`)
  if (effort !== '') args.push(`--effort=${effort}`)
  if (mode !== '') args.push(`--mode=${effectiveMode}`)
  if (config.sandbox) args.push('--sandbox')
  // plan 是只读模式：即使用户开了无人值守，也不该给它跳过权限
  if (config.skipPermissions && effectiveMode !== 'plan') args.push('--dangerously-skip-permissions')
  args.push(...config.extraArgs)
  return args
}

/** Provider registry name for one slot. */
export function providerNameFor(config, slot) {
  return `${config.providerPrefix}-${slot}`
}
