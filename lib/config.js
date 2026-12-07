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
export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])

/** Execution modes accepted by the CLI's `--mode` flag. */
export const MODES = Object.freeze(['accept-edits', 'auto', 'plan'])

export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000
export const DEFAULT_DISPOSE_GRACE_MS = 5000

/** Coerce to a trimmed non-empty string, else ''. */
function str(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Normalise the raw profile config into the shape the providers consume. */
export function resolveConfig(raw = {}) {
  const source = raw ?? {}
  const slots = {}
  const rawSlots = source.slots ?? {}
  for (const [key, value] of Object.entries(rawSlots)) {
    const slot = str(key)
    if (slot === '') continue
    const entry = value ?? {}
    slots[slot] = {
      model: str(entry.model),
      effort: str(entry.effort),
      mode: str(entry.mode),
      env: { ...(entry.env ?? {}) },
    }
  }
  const slotIds = Object.keys(slots)
  const defaultSlot = str(source.defaultSlot) || slotIds[0] || ''
  return {
    providerPrefix: str(source.providerPrefix) || DEFAULT_PROVIDER_PREFIX,
    command: str(source.command),
    slots,
    slotIds,
    defaultSlot,
    model: str(source.model),
    effort: str(source.effort),
    mode: str(source.mode),
    skipPermissions: source.skipPermissions !== false,
    sandbox: source.sandbox === true,
    timeoutMs: Number.isFinite(source.timeoutMs) && source.timeoutMs > 0 ? source.timeoutMs : DEFAULT_TIMEOUT_MS,
    disposeGraceMs:
      Number.isFinite(source.disposeGraceMs) && source.disposeGraceMs > 0
        ? source.disposeGraceMs
        : DEFAULT_DISPOSE_GRACE_MS,
    env: { ...(source.env ?? {}) },
    extraArgs: Array.isArray(source.extraArgs) ? source.extraArgs.filter(arg => typeof arg === 'string') : [],
  }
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
  const model = str(overrides.model) || slotConfig.model || config.model
  const effort = str(overrides.effort) || slotConfig.effort || config.effort
  const mode = str(overrides.mode) || slotConfig.mode || config.mode
  const args = ['--print', prompt, '--output-format', 'stream-json']
  if (model !== '') args.push('--model', model)
  if (effort !== '') args.push('--effort', effort)
  if (mode !== '') args.push('--mode', mode)
  if (config.sandbox) args.push('--sandbox')
  // plan 是只读模式：即使用户开了无人值守，也不该给它跳过权限
  if (config.skipPermissions && mode !== 'plan') args.push('--dangerously-skip-permissions')
  args.push(...config.extraArgs)
  return args
}

/** Provider registry name for one slot. */
export function providerNameFor(config, slot) {
  return `${config.providerPrefix}-${slot}`
}
