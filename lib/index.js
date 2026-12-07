/**
 * Antigravity (agy) subagent provider family plus one model-facing delegation
 * tool that can pick slot, model, and effort per call.
 *
 * DSH's stock delegation tool binds one provider to one static model. This
 * plugin keeps the official activation seam (cards, completion notices,
 * cancellation, `list_agents`) but registers one provider per account slot and
 * exposes a single tool whose arguments select the slot, model, and effort.
 */

import { EFFORTS, MODES, buildArgs, providerNameFor, resolveConfig } from './config.js'
import { resolveAgyCommand } from './resolve.js'
import { promptText, startAntigravityRun } from './run.js'

/** Services this plugin resolves from the host context. */
export const inject = ['subagents', 'subprocess', 'tools']

const CAPABILITIES = Object.freeze({
  agentOptions: true,
  agentPreset: false,
  outputSchema: false,
  depthLimit: false,
})

const TOOL_NAME = 'antigravity'

/** Slot name used when the profile configures no slots at all (single account). */
const DEFAULT_SLOT = 'default'

/** Coerce to a trimmed non-empty string, else undefined. */
function requireString(value, name) {
  if (typeof value !== 'string') throw new Error(`antigravity: "${name}" must be a string`)
  return value
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** One registered Antigravity provider bound to a single account slot. */
class AgyProvider {
  constructor(name, slot, ctx, config, commandPath, setSlotEnv, resolutionError) {
    this.name = name
    this.slot = slot
    this.ctx = ctx
    this.config = config
    this.commandPath = commandPath
    this.resolutionError = resolutionError
    const slotConfig = config.slots[slot] ?? { env: {} }
    this.env = { ...config.env, ...(slotConfig.env ?? {}) }
    // 没有配置槽位时只有一个隐式 provider：不要注入 AGY_SLOT；显式置空是为了
    // 清掉宿主环境里可能残留的同名变量（subprocess seam 以 undefined 为墓碑）。
    if (setSlotEnv) this.env.AGY_SLOT = slot
    else this.env.AGY_SLOT = undefined
    this.capabilities = CAPABILITIES
    this.inheritsParentContext = false
  }

  /**
   * Start one delegation in a fresh Antigravity CLI process.
   *
   * Per-call `agentOptions.model` / `agentOptions.reasoningEffort` override the
   * slot defaults; the slot itself is fixed by this provider instance.
   */
  async start(request) {
    if (this.resolutionError !== undefined) {
      throw new Error(`antigravity: ${this.resolutionError}`)
    }
    const prompt = promptText(request.prompt)
    const cwd = typeof request.cwd === 'string' && request.cwd !== '' ? request.cwd : process.cwd()
    const overrides = {
      model: nonEmpty(request.agentOptions?.model),
      effort: nonEmpty(request.agentOptions?.reasoningEffort),
      mode: nonEmpty(request.mode),
    }
    return startAntigravityRun(request, {
      command: this.commandPath,
      args: buildArgs(this.config, this.slot, prompt, overrides),
      cwd,
      env: this.env,
      graceMs: this.config.disposeGraceMs,
      timeoutMs: this.config.timeoutMs,
      spawn: spec => this.ctx.subprocess.spawn(spec),
      onError: (error, stopReason) => {
        this.ctx.logger?.warn?.(
          `subagent-agy "${this.name}": child run failed (${stopReason}): ${error.message}`,
        )
      },
    })
  }
}

/**
 * Build the model-facing delegation tool for the mounted slot providers.
 *
 * The description mirrors the stock subagent tool's wording so the model reads
 * it as an ordinary delegation tool rather than a bespoke command.
 */
function buildTool(ctx, config, singleAccount) {
  const slots = config.slotIds
  const defaultSlot = config.defaultSlot
  const slotHint = singleAccount
    ? 'No account slots are configured, so omit `slot` (the child runs with the launcher\'s default account).'
    : `Choose \`slot\` to pick the Antigravity account/egress (configured: ${slots.join(', ') || 'none'}; default ${defaultSlot || 'none'}).`
  return {
    name: TOOL_NAME,
    description:
      'Delegate a self-contained coding task to a Google Antigravity (agy) subagent: a separate process on this machine that edits files and runs commands in the parent workspace and returns only its final answer. '
      + `${slotHint} `
      + 'Use `model` and `effort` to pick the model route, and `mode: plan` for a read-only child. '
      + 'The child cannot see this conversation, so write everything it needs into `prompt`.',
    parameters: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'A short (3-5 word) description of the delegated task, for display.',
        },
        prompt: {
          type: 'string',
          description: 'The complete, self-contained task. The subagent cannot see the parent conversation.',
        },
        slot: {
          type: 'string',
          description: singleAccount
            ? 'Omit this: no account slots are configured.'
            : `Antigravity account slot to run on. Configured: ${slots.join(', ')}. Defaults to ${defaultSlot}.`,
        },
        model: {
          type: 'string',
          description: 'Model id passed to agy (for example gemini-4-hydrogen, claude-opus-5-5). Omit to use the slot default.',
        },
        effort: {
          type: 'string',
          enum: [...EFFORTS],
          description: `Reasoning effort: ${EFFORTS.join(' | ')}. Omit to use the slot default.`,
        },
        mode: {
          type: 'string',
          enum: [...MODES],
          description: 'Execution mode: accept-edits | auto | plan (plan is read-only). Omit to use the slot default.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory for the child; relative paths resolve against the parent directory.',
        },
      },
      required: ['description', 'prompt'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { kind: { type: 'string' }, name: { type: 'string' } },
        required: ['kind', 'name'],
        additionalProperties: false,
      },
      render: (args, value) => [{
        type: 'text',
        text: `Started Antigravity subagent "${value.name}" on slot ${args.slot ?? defaultSlot} (${args.description}). `
          + 'It runs in a separate process and reports its final answer when finished.',
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) throw new Error('antigravity tool requires a calling agent (exec.agent was undefined)')
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('antigravity: arguments must be an object')
      }
      const description = requireString(args.description, 'description').trim()
      if (description === '') throw new Error('antigravity: "description" must not be empty')
      const prompt = requireString(args.prompt, 'prompt')
      if (prompt.trim() === '') throw new Error('antigravity: "prompt" must not be empty')
      const rawSlot = args.slot === undefined ? undefined : requireString(args.slot, 'slot')
      const slot = nonEmpty(rawSlot) ?? defaultSlot
      if (slot === '' || !slots.includes(slot)) {
        throw new Error(
          `antigravity: unknown slot "${slot ?? ''}"; ${singleAccount
            ? 'this profile configures no slots, so omit the slot argument'
            : `configured: ${slots.join(', ')}`}`,
        )
      }
      const providerName = providerNameFor(config, slot)
      if (ctx.subagents.getProvider(providerName) === undefined) {
        throw new Error(`antigravity: provider "${providerName}" is not mounted for slot "${slot}"`)
      }
      const effort = nonEmpty(args.effort === undefined ? undefined : requireString(args.effort, 'effort'))
      if (effort !== undefined && !EFFORTS.includes(effort)) {
        throw new Error(`antigravity: unsupported effort "${effort}"; use ${EFFORTS.join(' | ')}`)
      }
      const mode = nonEmpty(args.mode === undefined ? undefined : requireString(args.mode, 'mode'))
      if (mode !== undefined && !MODES.includes(mode)) {
        throw new Error(`antigravity: unsupported mode "${mode}"; use ${MODES.join(' | ')}`)
      }
      const cwdArg = args.cwd === undefined ? undefined : requireString(args.cwd, 'cwd')
      const slotConfig = config.slots[slot] ?? {}
      const model = nonEmpty(args.model === undefined ? undefined : requireString(args.model, 'model'))
        ?? nonEmpty(slotConfig.model) ?? nonEmpty(config.model)
      const agentOptions = model === undefined && effort === undefined
        ? undefined
        : {
            ...(model === undefined ? {} : { model }),
            ...(effort === undefined ? {} : { reasoningEffort: effort }),
          }
      const name = (await ctx.subagents.startActivation({
        provider: providerName,
        label: description,
        parent,
        prompt: [{ type: 'text', text: prompt }],
        ...(cwdArg === undefined ? {} : { cwd: cwdArg }),
        ...(agentOptions === undefined ? {} : { agentOptions }),
        ...(mode === undefined ? {} : { mode }),
        signal: exec.signal,
        delivery: 'parent',
      })).name
      return { kind: 'activation', name }
    },
  }
}

/**
 * Mount one provider per configured slot and the shared delegation tool.
 *
 * @param ctx - plugin context.
 * @param rawConfig - profile configuration.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const resolution = resolveAgyCommand({ command: config.command })
  if (!resolution.ok) {
    ctx.logger?.warn?.(`subagent-agy: ${resolution.error}`)
  } else {
    ctx.logger?.debug?.(`subagent-agy: using Antigravity CLI at ${resolution.command}`)
  }
  // An explicitly configured launcher that cannot be resolved must fail at
  // start() rather than silently falling back to `agy` (which would drop slots).
  const commandPath = resolution.ok
    ? resolution.command
    : (config.command === '' ? 'agy' : config.command)
  const resolutionError = resolution.ok ? undefined : resolution.error
  const singleAccount = config.slotIds.length === 0
  const slotIds = singleAccount ? [DEFAULT_SLOT] : config.slotIds
  let defaultSlot = singleAccount ? DEFAULT_SLOT : config.defaultSlot
  if (!slotIds.includes(defaultSlot)) {
    ctx.logger?.warn?.(
      `subagent-agy: defaultSlot "${config.defaultSlot}" is not configured; using "${slotIds[0]}"`,
    )
    defaultSlot = slotIds[0]
  }
  const effective = { ...config, slotIds, defaultSlot }
  const providers = effective.slotIds.map(slot => new AgyProvider(
    providerNameFor(effective, slot),
    slot,
    ctx,
    effective,
    commandPath,
    !singleAccount,
    resolutionError,
  ))
  if (singleAccount) {
    ctx.logger?.debug?.('subagent-agy: no slots configured; using the launcher default account')
    if (/agy-acc$/.test(commandPath)) {
      ctx.logger?.warn?.(
        'subagent-agy: no slots configured but `command` is agy-acc, which requires AGY_SLOT; '
        + 'add a `slots` entry or point `command` at `agy` directly',
      )
    }
  }
  for (const provider of providers) ctx.subagents.registerProvider(provider)
  ctx.effect(() => {
    const unregister = ctx.tools.register(buildTool(ctx, effective, singleAccount))
    return () => unregister()
  })
}

export { buildArgs, providerNameFor, resolveConfig } from './config.js'
