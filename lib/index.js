/**
 * Antigravity (agy) subagent provider family plus one model-facing delegation
 * tool that can pick slot, model, and effort per call.
 *
 * DSH's stock delegation tool binds one provider to one static model. This
 * plugin keeps the official activation seam (cards, completion notices,
 * cancellation, `list_agents`) but registers one provider per account slot and
 * exposes a single tool whose arguments select the slot, model, and effort.
 */

import { EFFORTS, MODES, buildArgs, effortSuffixOf, providerNameFor, resolveConfig, stripEffortSuffix } from './config.js'
import { createCatalog, formatCatalog } from './models.js'
import { resolveAgyCommand } from './resolve.js'
import { relative as relativePath, resolve as resolvePath, isAbsolute, sep } from 'node:path'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'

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

/** Discovery tool: the seam has no model catalog, so a tool carries it. */
const MODELS_TOOL_NAME = 'list_antigravity_models'

/** Slot name used when the profile configures no slots at all (single account). */
const DEFAULT_SLOT = 'default'

/** Coerce to a trimmed non-empty string, else undefined. */
function requireString(value, name, prefix = TOOL_NAME) {
  if (typeof value !== 'string') throw new Error(`${prefix}: "${name}" must be a string`)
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
      // Single-account mode has no slot name: never invent the synthetic one.
      slotLabel: typeof this.env.AGY_SLOT === 'string' ? this.env.AGY_SLOT : undefined,
      // Diagnostics need the effective mode: `plan` changes the permission hint.
      mode: overrides.mode || (this.config.slots[this.slot]?.mode ?? '') || this.config.mode,
      spawn: spec => this.ctx.subprocess.spawn(spec),
      onError: (error, stopReason) => {
        this.ctx.logger?.warn?.(
          `subagent-agy "${this.name}": child run failed (${stopReason}): ${error.message}`,
        )
      },
    })
  }
}

/** Absolute real path when it exists, else the value itself (lexical check). */
function realOrSelf(value) {
  try {
    return realpathSync(value)
  } catch {
    return value
  }
}

/** One slot's configured defaults, as a short phrase for tool text. */
function slotDefaultsText(config, slot) {
  const entry = config.slots[slot] ?? {}
  // Same precedence as buildArgs: slot value, then the plugin-wide default.
  const rawModel = entry.model || config.model
  const model = stripEffortSuffix(rawModel)
  // Mirror buildArgs: a slot model owns its effort; the plugin default only
  // applies when no slot model overrides the global one.
  const effort = entry.effort || effortSuffixOf(rawModel) || (entry.model ? '' : config.effort)
  const mode = entry.mode || config.mode
  const bits = []
  if (model !== undefined && model !== '') bits.push(`model ${model}`)
  if (effort !== undefined && effort !== '') bits.push(`effort ${effort}`)
  if (mode !== undefined && mode !== '') bits.push(`mode ${mode}`)
  return bits.join(', ')
}

/** Model ids a slot advertises from configuration; advisory, never a restriction. */
function configuredModels(config, slot) {
  const slotModels = config.slots[slot]?.models ?? []
  return slotModels.length > 0 ? slotModels : config.models
}

/**
 * Model ids discovered from the account itself (cached `agy models` result).
 *
 * Only live discovery is authoritative here: the configured `models` list is
 * advisory and may be a subset, so it must never reject a call.
 */
/**
 * Build one actionable model-refusal message.
 *
 * The message must never claim more than the plugin knows: a sibling slot that
 * was never queried is "not checked yet", not "does not have it".
 */
function refusalFor({ catalog, slots, slot, model, effort, known, singleAccount, discoveryEnabled }) {
  const shown = known.slice(0, 8).join(', ') + (known.length > 8 ? ', …' : '')
  if (singleAccount) {
    return `antigravity: this account does not offer model "${model}" (it lists: ${shown}). `
      + (discoveryEnabled === false
        ? 'Omit `model` to use the account default.'
        : 'Call list_antigravity_models with `refresh: true` to confirm.')
  }
  const wanted = effort ?? effortSuffixOf(model)
  const elsewhere = slots.filter(id => {
    if (id === slot) return false
    const ids = knownModelIds(catalog, id)
    if (!offersModel(ids, model)) return false
    if (wanted === undefined) return true
    const options = effortOptions(ids, model)
    return options.length === 0 || options.includes(wanted)
  })
  if (elsewhere.length > 0) {
    return `antigravity: slot "${slot}" does not offer model "${model}" (it lists: ${shown}). `
      + `${elsewhere.length === 1 ? 'Slot' : 'Slots'} ${elsewhere.map(id => `"${id}"`).join(', ')} `
      + `${elsewhere.length === 1 ? 'lists' : 'list'} it — retry with ${elsewhere.length === 1 ? 'that slot' : 'one of those slots'}.`
  }
  const unqueried = slots.filter(id => id !== slot && knownModelIds(catalog, id).length === 0)
  if (unqueried.length > 0) {
    return `antigravity: slot "${slot}" does not offer model "${model}" (it lists: ${shown}). `
      + `${unqueried.length === 1 ? 'Slot' : 'Slots'} ${unqueried.map(id => `"${id}"`).join(', ')} `
      + `${unqueried.length === 1 ? 'has' : 'have'} not been queried yet — call list_antigravity_models with a slot to check `
      + `${unqueried.length === 1 ? 'it' : 'them'}.`
  }
  return `antigravity: slot "${slot}" does not offer model "${model}" (it lists: ${shown}). `
    + 'No cached slot lists it — call list_antigravity_models with `slot: "' + slot + '"` and `refresh: true` to confirm.'
}

function knownModelIds(catalog, slot) {
  return catalog?.peek?.(slot)?.entries?.map(entry => entry.id) ?? []
}

/** Effort variants the cached listing advertises for one model base, in EFFORTS order. */
function effortOptions(ids, model) {
  const base = stripEffortSuffix(model).toLowerCase()
  const found = new Set()
  for (const id of ids) {
    const known = id.toLowerCase()
    if (stripEffortSuffix(known) !== base) continue
    const effort = effortSuffixOf(known)
    if (effort !== undefined) found.add(effort)
  }
  return EFFORTS.filter(effort => found.has(effort))
}

/**
 * Whether a known-id list covers a requested model.
 *
 * Matching is by base id: `X` and `X-high` cover one another (a suffix is an
 * effort, and `buildArgs` folds it), but `gemini-4` never covers
 * `gemini-4-hydrogen`, and a family variant such as `orchestrator-neon` is a
 * different model, not an effort.
 */
function offersModel(ids, model) {
  const base = stripEffortSuffix(model).toLowerCase()
  if (base === '') return false
  const exact = model.toLowerCase()
  return ids.some(id => {
    const known = id.toLowerCase()
    return known === exact || stripEffortSuffix(known) === base
  })
}

/**
 * Build the model-facing delegation tool for the mounted slot providers.
 *
 * The description mirrors the stock subagent tool's wording so the model reads
 * it as an ordinary delegation tool rather than a bespoke command. It also names
 * each slot's configured default and points at `list_antigravity_models`,
 * because the subagent seam itself carries no model catalog.
 */
function buildTool(ctx, config, singleAccount, discoveryEnabled, catalog) {
  const slots = config.slotIds
  const defaultSlot = config.defaultSlot
  const slotHint = singleAccount
    ? 'No account slots are configured, so omit `slot` (the child runs with the launcher\'s default account).'
    : `Choose \`slot\` to pick the Antigravity account/egress. Slots: ${
      slots.map(slot => `${slot} (${slotDefaultsText(config, slot) || 'no configured default'})`).join(', ')
    }; default ${defaultSlot || 'none'}.`
  // With no slots a plugin-wide default may still apply, so never say "agy
  // default" then. With slots each field can differ per slot: stay neutral.
  const defaultHintFor = field => {
    if (!singleAccount) return 'Omit to use the slot default.'
    const value = config[field]
    return value === undefined || value === ''
      ? 'Omit to use the agy default.'
      : `Omit to use the configured default (${field} ${value}).`
  }
  const hints = slots
    .map(slot => ({ slot, models: configuredModels(config, slot) }))
    .filter(entry => entry.models.length > 0)
    .map(entry => {
      const list = entry.models.slice(0, 12).join(', ')
      const more = entry.models.length > 12 ? ', …' : ''
      return singleAccount ? `${list}${more}` : `slot ${entry.slot}: ${list}${more}`
    })
  const discoveryHint = discoveryEnabled === false
    ? ''
    : singleAccount
      ? 'Model ids are account-specific: call `list_antigravity_models` to see every id the account can run. '
      : 'Model ids are account-specific: call `list_antigravity_models` with a slot before using a non-default model. '
  return {
    name: TOOL_NAME,
    description:
      'Delegate a self-contained coding task to a Google Antigravity (agy) subagent: a separate process on this machine that edits files and runs commands in the parent workspace and returns only its final answer. '
      + `${slotHint} `
      + 'Use `model` and `effort` to pick the model route, and `mode: plan` for a read-only child. '
      + discoveryHint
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
          description: 'Model id passed to agy (for example gemini-4-hydrogen, claude-opus-5-5). '
            + 'An effort-suffixed id such as gemini-4-hydrogen-xhigh is also accepted.'
            + ` ${defaultHintFor('model')}`
            + (hints.length === 0 ? '' : ` Configured model ids — ${hints.join('; ')}.`),
        },
        effort: {
          type: 'string',
          enum: [...EFFORTS],
          description: `Reasoning effort: ${EFFORTS.join(' | ')}. ${defaultHintFor('effort')}`,
        },
        mode: {
          type: 'string',
          enum: [...MODES],
          description: `Execution mode: accept-edits | auto | plan (plan is read-only). ${defaultHintFor('mode')}`,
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
        text: `Started Antigravity subagent "${value.name}" on ${
          singleAccount ? 'the default account' : `slot ${args.slot ?? defaultSlot}`
        } (${args.description}). `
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
      if (rawSlot !== undefined && nonEmpty(rawSlot) === undefined) {
        throw new Error('antigravity: "slot" must not be empty')
      }
      if (singleAccount && rawSlot !== undefined) {
        throw new Error('antigravity: this profile configures no slots, so omit the slot argument')
      }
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
      if (cwdArg !== undefined && nonEmpty(cwdArg) !== undefined && config.allowExternalCwd !== true) {
        // The session's directory, not the daemon's: DSH resolves a relative
        // child cwd against the parent agent's working directory.
        let root
        const service = ctx.get?.('workingDirectory')
        if (service === undefined) {
          root = process.cwd()
          ctx.logger?.warn?.('subagent-agy: workingDirectory service is unavailable; checking cwd against the process directory')
        } else {
          try {
            root = await service.ensure(parent, exec.signal)
          } catch (error) {
            // Fail closed: an unverified cwd is worse than a rejected call.
            throw new Error(`antigravity: could not resolve the session workspace for the cwd check: ${error.message}`)
          }
        }
        const realRoot = realOrSelf(root)
        const target = realOrSelf(resolvePath(root, cwdArg))
        const rel = relativePath(realRoot, target)
        // `..dots` is a child, not an escape; only `..` and `../…` are outside.
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          throw new Error(
            `antigravity: cwd "${cwdArg}" is outside the session workspace (${realRoot}); `
            + 'set allowExternalCwd: true only if that is intended.',
          )
        }
      }
      // Only an explicit call model becomes an override: slot/plugin defaults
      // are resolved (with their suffix precedence) inside buildArgs.
      const model = nonEmpty(args.model === undefined ? undefined : requireString(args.model, 'model'))
      const agentOptions = model === undefined && effort === undefined
        ? undefined
        : {
            ...(model === undefined ? {} : { model }),
            ...(effort === undefined ? {} : { reasoningEffort: effort }),
          }
      if (model !== undefined) {
        const known = knownModelIds(catalog, slot)
        if (known.length > 0) {
          if (!offersModel(known, model)) {
            throw new Error(refusalFor({ catalog, slots, slot, model, effort, known, singleAccount, discoveryEnabled }))
          }
          // The model exists but may not offer the requested effort.
          const wanted = effort ?? effortSuffixOf(model)
          const options = effortOptions(known, model)
          if (wanted !== undefined && options.length === 0) {
            throw new Error(
              `antigravity: model "${stripEffortSuffix(model)}" does not accept an effort `
              + `(slot "${slot}" lists it without effort variants). Retry with \`effort\` omitted.`,
            )
          }
          if (wanted !== undefined && !options.includes(wanted)) {
            throw new Error(
              `antigravity: slot "${slot}" offers model "${stripEffortSuffix(model)}" with effort `
              + `${options.join(' | ')}; "${wanted}" is not available. Retry with one of those, or omit \`effort\`.`,
            )
          }
        }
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
 * Build the model-discovery tool for the mounted slot providers.
 *
 * DeepSeek Harness keeps no model catalog on a subagent provider, so the only
 * place a calling model can learn the real routes is a tool that asks the
 * account. This mirrors the stock `list_subagent_models` shape: no argument
 * enumerates the providers, one argument enumerates that provider's models.
 */
function buildModelsTool(config, singleAccount, catalog, providerBySlot, resolutionError) {
  const slots = config.slotIds
  const defaultSlot = config.defaultSlot
  const multiSlot = !singleAccount && slots.length > 1
  const slotDescription = singleAccount
    ? 'Omit this: no account slots are configured, so the launcher\'s default account is inspected.'
    : multiSlot
      ? `Antigravity account slot to query. Configured: ${slots.join(', ')}. Omit it to summarize every slot instead.`
      : `Antigravity account slot to query. Configured: ${slots.join(', ')}; omit it to query that slot.`
  const ttlSeconds = Math.round(config.modelsTtlMs / 1000)
  const ttlText = ttlSeconds >= 90 ? `${Math.round(ttlSeconds / 60)} min` : `${ttlSeconds}s`
  const cacheLine = config.modelsTtlMs <= 0
    ? 'Caching is disabled, so every slot query asks agy again. '
    : `A slot listing is cached for about ${ttlText}; pass \`refresh: true\`${multiSlot ? ' together with `slot`' : ''} to ask agy again. `
  return {
    name: MODELS_TOOL_NAME,
    description:
      'List the Antigravity (agy) models an account slot can run. '
      + (multiSlot
        ? 'Omit `slot` for a one-line summary per configured slot; pass `slot` to run `agy models` inside that account. '
        : 'Runs `agy models` inside the account and returns every model id with its effort variants. ')
      + cacheLine
      + 'Call this before choosing `model`/`effort` in the `antigravity` tool rather than guessing a model id.',
    parameters: {
      type: 'object',
      properties: {
        slot: { type: 'string', description: slotDescription },
        refresh: {
          type: 'boolean',
          description: multiSlot
            ? 'Bypass the cached listing; requires `slot` because the summary never queries agy.'
            : 'Bypass the cached listing and ask agy again.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.()
      if (args !== null && args !== undefined && (typeof args !== 'object' || Array.isArray(args))) {
        throw new Error(`${MODELS_TOOL_NAME}: arguments must be an object`)
      }
      const request = args ?? {}
      const rawSlot = request.slot === undefined
        ? undefined
        : requireString(request.slot, 'slot', MODELS_TOOL_NAME)
      if (singleAccount && rawSlot !== undefined) {
        throw new Error(`${MODELS_TOOL_NAME}: this profile configures no slots, so omit the slot argument`)
      }
      if (request.refresh !== undefined && typeof request.refresh !== 'boolean') {
        throw new Error(`${MODELS_TOOL_NAME}: "refresh" must be a boolean`)
      }
      if (rawSlot !== undefined && nonEmpty(rawSlot) === undefined) {
        throw new Error(`${MODELS_TOOL_NAME}: "slot" must not be empty`)
      }
      const slot = nonEmpty(rawSlot) ?? defaultSlot
      if (slot === '' || !slots.includes(slot)) {
        throw new Error(
          `${MODELS_TOOL_NAME}: unknown slot "${slot ?? ''}"; ${singleAccount
            ? 'this profile configures no slots, so omit the slot argument'
            : `configured: ${slots.join(', ')}`}`,
        )
      }
      const provider = providerBySlot.get(slot)
      if (provider === undefined) {
        throw new Error(`${MODELS_TOOL_NAME}: slot "${slot}" has no mounted provider`)
      }
      // A configured launcher that cannot be resolved must not be replaced by a
      // bare `agy` probe: that would report another account's models.
      if (resolutionError !== undefined) throw new Error(`${MODELS_TOOL_NAME}: ${resolutionError}`)
      // No explicit slot means "summarize the slots". A single configured (or
      // implicit) account has nothing to summarize, so query it directly.
      if (!singleAccount && request.slot === undefined && slots.length > 1) {
        if (request.refresh === true) {
          throw new Error(`${MODELS_TOOL_NAME}: "refresh" requires a "slot" when several slots are configured`)
        }
        const rows = slots.map(id => {
          const hit = catalog.peek(id)
          const state = hit === undefined
            ? (config.modelsTtlMs <= 0 ? 'caching disabled' : 'not queried yet')
            : `${hit.entries.length} models (cached, ${Math.round((hit.ageMs ?? 0) / 1000)}s ago)`
          return `slot ${id}: default ${slotDefaultsText(config, id) || 'none'}; ${state}`
        }).join('\n')
        return config.modelsTtlMs <= 0
          ? `${rows}\nPass \`slot\` to query one account.`
          : `${rows}\nPass \`slot\` to query one account (add \`refresh: true\` to bypass the cache).`
      }
      let result
      try {
        result = await catalog.read({
          key: slot,
          env: provider.env,
          refresh: request.refresh === true,
          signal: exec?.signal,
        })
      } catch (error) {
        exec?.signal?.throwIfAborted?.()
        if (error?.name === 'AbortError') throw error
        // A dead launcher must not hide what the profile already declares.
        const fallback = configuredModels(config, slot)
        if (fallback.length === 0) throw error
        const where = singleAccount ? 'account' : `slot ${slot}`
        return `${where}: live query failed (${error.message}); configured model ids: ${fallback.join(', ')}`
      }
      exec?.signal?.throwIfAborted?.()
      const configured = configuredModels(config, slot)
      const text = formatCatalog(slot, result.entries, {
        ...result,
        ...(singleAccount ? { scope: 'account' } : {}),
      })
      return result.entries.length === 0 && configured.length > 0
        ? `${text}\nConfigured model ids: ${configured.join(', ')}`
        : text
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
  const providerBySlot = new Map(providers.map(provider => [provider.slot, provider]))
  const catalog = createCatalog({
    spawn: spec => ctx.subprocess.spawn(spec),
    command: commandPath,
    args: ['models'],
    // A listing does not belong to the workspace; keep it out of it.
    cwd: tmpdir(),
    graceMs: effective.disposeGraceMs,
    timeoutMs: effective.modelsTimeoutMs,
    ttlMs: effective.modelsTtlMs,
  })
  ctx.effect(() => {
    const unregisterProviders = providers.map(provider => ctx.subagents.registerProvider(provider))
    // Register discovery first: the delegation description may only point at a
    // tool that actually exists, and a name collision must never take the
    // delegation tool down with it.
    let unregisterModels = () => {}
    let discoveryEnabled = false
    try {
      unregisterModels = ctx.tools.register(
        buildModelsTool(effective, singleAccount, catalog, providerBySlot, resolutionError),
      )
      discoveryEnabled = true
    } catch (error) {
      ctx.logger?.warn?.(`subagent-agy: model discovery tool unavailable: ${error.message}`)
    }
    let unregisterTool
    try {
      unregisterTool = ctx.tools.register(buildTool(ctx, effective, singleAccount, discoveryEnabled, catalog))
    } catch (error) {
      // Never leave the discovery tool behind when its sibling cannot mount.
      unregisterModels()
      for (const unregister of unregisterProviders) unregister?.()
      throw error
    }
    return () => {
      unregisterTool()
      unregisterModels()
      catalog.clear()
      for (const unregister of unregisterProviders) unregister?.()
    }
  })
}

export { buildArgs, providerNameFor, resolveConfig } from './config.js'
