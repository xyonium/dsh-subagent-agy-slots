/**
 * Antigravity (agy) subagent provider family plus one model-facing delegation
 * tool that can pick slot, model, and effort per call.
 *
 * DSH's stock delegation tool binds one provider to one static model. This
 * plugin keeps the official activation seam (cards, completion notices,
 * cancellation, `list_agents`) but registers one provider per account slot and
 * exposes a single tool whose arguments select the slot, model, and effort.
 */

import { EFFORTS, buildArgs, providerNameFor, resolveConfig } from './config.js'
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

/** Coerce to a trimmed non-empty string, else undefined. */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** One registered Antigravity provider bound to a single account slot. */
class AgyProvider {
  constructor(name, slot, ctx, config, commandPath) {
    this.name = name
    this.slot = slot
    this.ctx = ctx
    this.config = config
    this.commandPath = commandPath
    const slotConfig = config.slots[slot] ?? { env: {} }
    this.env = { ...config.env, ...(slotConfig.env ?? {}), AGY_SLOT: slot }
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
    const prompt = promptText(request.prompt)
    const cwd = typeof request.cwd === 'string' && request.cwd !== '' ? request.cwd : process.cwd()
    const overrides = {
      model: nonEmpty(request.agentOptions?.model),
      effort: nonEmpty(request.agentOptions?.reasoningEffort),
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
function buildTool(ctx, config) {
  const slots = config.slotIds
  const defaultSlot = config.defaultSlot
  return {
    name: TOOL_NAME,
    description:
      'Delegate a self-contained coding task to a Google Antigravity (agy) subagent: a separate process on this machine that edits files and runs commands in the parent workspace and returns only its final answer. '
      + `Choose \`slot\` to pick the Antigravity account/egress (configured: ${slots.join(', ') || 'none'}; default ${defaultSlot || 'none'}), `
      + '`model` and `effort` to pick the model route, and `mode: plan` for a read-only child. '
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
          description: `Antigravity account slot to run on. Configured: ${slots.join(', ') || 'none'}. Defaults to ${defaultSlot || 'the only slot'}.`,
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
      const slot = nonEmpty(args.slot) ?? defaultSlot
      if (slot === '' || !slots.includes(slot)) {
        throw new Error(`antigravity: unknown slot "${slot ?? ''}"; configured: ${slots.join(', ') || 'none'}`)
      }
      const providerName = providerNameFor(config, slot)
      if (ctx.subagents.getProvider(providerName) === undefined) {
        throw new Error(`antigravity: provider "${providerName}" is not mounted for slot "${slot}"`)
      }
      const effort = nonEmpty(args.effort)
      if (effort !== undefined && !EFFORTS.includes(effort)) {
        throw new Error(`antigravity: unsupported effort "${effort}"; use ${EFFORTS.join(' | ')}`)
      }
      const slotConfig = config.slots[slot] ?? {}
      const model = nonEmpty(args.model) ?? nonEmpty(slotConfig.model) ?? nonEmpty(config.model)
      const agentOptions = model === undefined && effort === undefined
        ? undefined
        : {
            ...(model === undefined ? {} : { model }),
            ...(effort === undefined ? {} : { reasoningEffort: effort }),
          }
      const name = (await ctx.subagents.startActivation({
        provider: providerName,
        label: args.description,
        parent,
        prompt: [{ type: 'text', text: args.prompt }],
        ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
        ...(agentOptions === undefined ? {} : { agentOptions }),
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
  const commandPath = resolution.ok ? resolution.command : 'agy'
  const providers = config.slotIds.map(slot => new AgyProvider(
    providerNameFor(config, slot),
    slot,
    ctx,
    config,
    commandPath,
  ))
  if (providers.length === 0) ctx.logger?.warn?.('subagent-agy: no slots configured; the tool will reject every call')
  for (const provider of providers) ctx.subagents.registerProvider(provider)
  ctx.effect(() => {
    const unregister = ctx.tools.register(buildTool(ctx, config))
    return () => unregister()
  })
}

export { buildArgs, providerNameFor, resolveConfig } from './config.js'
