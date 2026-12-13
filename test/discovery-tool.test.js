import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'

import { apply } from '../lib/index.js'

let launcher = ''
let launcherDir = ''

before(() => {
  // A resolvable launcher: the probe spawns a stand-in, but resolution is real.
  launcherDir = mkdtempSync(join(tmpdir(), 'agy-models-'))
  launcher = join(launcherDir, 'agy-acc')
  writeFileSync(launcher, '#!/bin/sh\nexit 0\n')
  chmodSync(launcher, 0o755)
})

after(() => {
  rmSync(launcherDir, { recursive: true, force: true })
})

const LISTING = [
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
].join('\n')

/** Context stand-in that also records `agy models` spawn specs. */
function makeCtx(listing = LISTING) {
  const providers = new Map()
  const tools = new Map()
  const spawns = []
  const activations = []
  const ctx = {
    get(name) {
      if (name !== 'workingDirectory') return undefined
      return { ensure: async () => '/tmp/ws-root' }
    },
    providers,
    tools,
    registered: tools,
    spawns,
    activations,
    subagents: {
      registerProvider(provider) {
        providers.set(provider.name, provider)
      },
      getProvider(name) {
        return providers.get(name)
      },
      async startActivation(request) {
        activations.push(request)
        return { name: `agent-${activations.length}` }
      },
    },
    subprocess: {
      spawn(spec) {
        spawns.push(spec)
        const stdout = new EventEmitter()
        const stderr = new EventEmitter()
        queueMicrotask(() => {
          const text = typeof listing === 'function' ? listing(spec) : listing
          stdout.emit('data', Buffer.from(text))
          stderr.emit('data', Buffer.from('Fetching available models...\n'))
        })
        return {
          stdout,
          stderr,
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate() {},
        }
      },
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
      get(name) {
        return tools.get(name)
      },
    },
    effect(callback) {
      return callback()
    },
    logger: { debug() {}, warn() {} },
  }
  return ctx
}

const exec = { agent: {}, signal: new AbortController().signal }

test('discovery is registered next to the delegation tool', () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 2: {}, 9: {} } })
  assert.deepEqual([...ctx.registered.keys()].sort(), ['antigravity', 'list_antigravity_models'])
})

test('a failing discovery registration never takes the delegation tool down', () => {
  const ctx = makeCtx()
  const register = ctx.tools.register
  ctx.tools.register = tool => {
    if (tool.name === 'list_antigravity_models') throw new Error('name already in use')
    return register(tool)
  }
  apply(ctx, { command: launcher, slots: { 2: {} } })
  assert.deepEqual([...ctx.registered.keys()], ['antigravity'])
})

test('no argument summarizes slots without probing any account', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, defaultSlot: '9', slots: { 2: { model: 'gemini-4-hydrogen', effort: 'medium' }, 9: {} } })
  const text = await ctx.tools.get('list_antigravity_models').execute({}, exec)
  assert.match(text, /slot 2: default model gemini-4-hydrogen, effort medium; not queried yet/)
  assert.match(text, /slot 9: default none/)
  assert.equal(ctx.spawns.length, 0)
})

test('one slot queries that account and renders the catalog', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 2: {}, 9: {} } })
  const text = await ctx.tools.get('list_antigravity_models').execute({ slot: '9' }, exec)
  assert.match(text, /^slot 9 — 3 models \(live\)/)
  assert.match(text, /gemini-4-hydrogen — Gemini 4 Hydrogen — effort: low \| high/)
  assert.equal(ctx.spawns.length, 1)
  assert.deepEqual(ctx.spawns[0].argv.slice(1), ['models'])
  assert.equal(ctx.spawns[0].env.AGY_SLOT, '9')
  // The second call is served from the cache.
  await ctx.tools.get('list_antigravity_models').execute({ slot: '9' }, exec)
  assert.equal(ctx.spawns.length, 1)
})

test('a single implicit account is queried directly and leaves AGY_SLOT unset', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher })
  const text = await ctx.tools.get('list_antigravity_models').execute({}, exec)
  assert.match(text, /^account — 3 models/)
  assert.equal(ctx.spawns[0].env.AGY_SLOT, undefined)
})

test('a dead launcher still reports the configured model ids', async () => {
  const ctx = makeCtx()
  apply(ctx, {
    command: launcher,
    slots: { 9: { models: ['gemini-4-hydrogen', 'claude-opus-5-5'] } },
  })
  ctx.subprocess.spawn = () => {
    throw new Error('spawn EACCES')
  }
  const text = await ctx.tools.get('list_antigravity_models').execute({ slot: '9' }, exec)
  assert.match(text, /live query failed/)
  assert.match(text, /configured model ids: gemini-4-hydrogen, claude-opus-5-5/)
})

test('an empty listing appends the configured model ids', async () => {
  const ctx = makeCtx('')
  apply(ctx, { command: launcher, slots: { 9: { models: ['gemini-4-hydrogen'] } } })
  const text = await ctx.tools.get('list_antigravity_models').execute({ slot: '9' }, exec)
  assert.match(text, /no models returned/)
  assert.match(text, /Configured model ids: gemini-4-hydrogen/)
})

test('an aborted call fails as cancelled instead of returning configured models', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 9: { models: ['gemini-4-hydrogen'] } } })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    ctx.tools.get('list_antigravity_models').execute({ slot: '9' }, { agent: {}, signal: controller.signal }),
    /abort/i,
  )
})

test('an aborted call is cancelled on the summary path and on a cache hit', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 2: {}, 9: {} } })
  const tool = ctx.tools.get('list_antigravity_models')
  await tool.execute({ slot: '9' }, exec) // warm the cache
  const controller = new AbortController()
  controller.abort()
  const aborted = { agent: {}, signal: controller.signal }
  await assert.rejects(tool.execute({}, aborted), /abort/i)
  await assert.rejects(tool.execute({ slot: '9' }, aborted), /abort/i)
})

test('empty slot, and refresh without a slot, are rejected', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 2: {}, 9: {} } })
  const tool = ctx.tools.get('list_antigravity_models')
  await assert.rejects(tool.execute({ slot: '   ' }, exec), /"slot" must not be empty/)
  await assert.rejects(tool.execute({ refresh: true }, exec), /"refresh" requires a "slot"/)
})

test('unknown slot, bad refresh type, and unresolvable launcher fail loudly', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 2: {} } })
  const tool = ctx.tools.get('list_antigravity_models')
  await assert.rejects(tool.execute({ slot: '9' }, exec), /unknown slot "9"/)
  await assert.rejects(tool.execute({ slot: '2', refresh: 'yes' }, exec), /"refresh" must be a boolean/)
  await assert.rejects(tool.execute({ slot: 2 }, exec), /"slot" must be a string/)

  const broken = makeCtx()
  apply(broken, { command: '/nonexistent/gacc/bin/agy-acc', slots: { 2: {} } })
  await assert.rejects(
    broken.tools.get('list_antigravity_models').execute({ slot: '2' }, exec),
    /list_antigravity_models: .*not an executable file/i,
  )
})

test('a failing delegation registration unregisters the discovery tool', () => {
  const ctx = makeCtx()
  const register = ctx.tools.register
  ctx.tools.register = tool => {
    if (tool.name === 'antigravity') throw new Error('name already in use')
    return register(tool)
  }
  assert.throws(() => apply(ctx, { command: launcher, slots: { 2: {} } }), /name already in use/)
  assert.equal(ctx.registered.has('list_antigravity_models'), false)
})

test('single-account fallback and delegation never mention a slot', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, models: ['gemini-4-hydrogen'] })
  ctx.subprocess.spawn = () => {
    throw new Error('spawn EACCES')
  }
  const text = await ctx.tools.get('list_antigravity_models').execute({}, { agent: {}, signal: undefined })
  assert.match(text, /^account: live query failed/)
  await assert.rejects(
    ctx.tools.get('antigravity').execute(
      { description: 'x', prompt: 'y', slot: 'default' },
      { agent: {}, signal: new AbortController().signal },
    ),
    /configures no slots/,
  )
})

test('a single-account profile rejects any explicit slot, even "default"', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher })
  const tool = ctx.tools.get('list_antigravity_models')
  await assert.rejects(tool.execute({ slot: 'default' }, exec), /configures no slots/)
  const text = await tool.execute({}, exec)
  assert.match(text, /^account — 3 models/)
})

test('the delegation description drops the discovery hint when that tool failed to mount', () => {
  const ctx = makeCtx()
  const register = ctx.tools.register
  ctx.tools.register = tool => {
    if (tool.name === 'list_antigravity_models') throw new Error('name already in use')
    return register(tool)
  }
  apply(ctx, { command: launcher, slots: { 2: {} } })
  assert.equal(ctx.registered.get('antigravity').description.includes('list_antigravity_models'), false)
})

test('default hints stay truthful per configuration shape', () => {
  const multi = makeCtx()
  apply(multi, { command: launcher, defaultSlot: '9', slots: { 2: { model: 'gemini-4-hydrogen', effort: 'low' }, 9: {} } })
  const multiFields = multi.registered.get('antigravity').parameters.properties
  for (const field of ['model', 'effort', 'mode']) {
    assert.match(multiFields[field].description, /slot default/)
    assert.equal(multiFields[field].description.includes('agy default'), false)
  }

  const single = makeCtx()
  apply(single, { command: launcher, model: 'gemini-4-hydrogen' })
  const singleFields = single.registered.get('antigravity').parameters.properties
  assert.match(singleFields.model.description, /configured default \(model gemini-4-hydrogen\)/)
  assert.match(singleFields.effort.description, /agy default/)
})

test('configured model ids are capped in the parameter description', () => {
  const models = Array.from({ length: 14 }, (_, index) => `model-${index}`)
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 9: { models } } })
  const description = ctx.registered.get('antigravity').parameters.properties.model.description
  assert.match(description, /model-11, …/)
  assert.equal(description.includes('model-12'), false)
})

test('modelsTtlMs: 0 is described and reported as disabled caching', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 2: {}, 9: {} }, modelsTtlMs: 0 })
  const tool = ctx.tools.get('list_antigravity_models')
  assert.match(tool.description, /Caching is disabled/)
  const text = await tool.execute({}, exec)
  assert.match(text, /slot 2: default none; caching disabled/)
  assert.equal(text.includes('refresh: true'), false)
})

test('a model the slot cannot offer fails fast and names the slot that can', async () => {
  const hydrogen = 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n'
  const neon = 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
  const ctx = makeCtx(spec => (spec.env.AGY_SLOT === '9' ? neon : hydrogen))
  apply(ctx, { command: launcher, defaultSlot: '7', slots: { 7: {}, 9: {} } })
  const models = ctx.tools.get('list_antigravity_models')
  await models.execute({ slot: '7' }, exec)
  await models.execute({ slot: '9' }, exec)

  await assert.rejects(
    ctx.tools.get('antigravity').execute(
      { description: 'x', prompt: 'y', slot: '7', model: 'gemini-4-neon' },
      exec,
    ),
    /slot "7" does not offer model "gemini-4-neon".*Slot "9" lists it — retry with that slot/,
  )
  // The refusal happens before any child starts.
  assert.equal(ctx.activations.length, 0)

  await ctx.tools.get('antigravity').execute(
    { description: 'x', prompt: 'y', slot: '9', model: 'gemini-4-neon' },
    exec,
  )
  assert.equal(ctx.activations.length, 1)
  assert.equal(ctx.activations[0].provider, 'agy-9')
})

test('an unqueried sibling is described as unchecked, not as missing the model', async () => {
  const ctx = makeCtx('gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n')
  apply(ctx, { command: launcher, defaultSlot: '7', slots: { 7: {}, 9: {} } })
  await ctx.tools.get('list_antigravity_models').execute({ slot: '7' }, exec)
  await assert.rejects(
    ctx.tools.get('antigravity').execute(
      { description: 'x', prompt: 'y', model: 'gemini-4-neon' },
      exec,
    ),
    /Slot "9" has not been queried yet — call list_antigravity_models with a slot to check it/,
  )
  assert.equal(ctx.activations.length, 0)
})

test('a fully checked profile refuses with a slot-scoped refresh hint', async () => {
  const ctx = makeCtx('gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n')
  apply(ctx, { command: launcher, defaultSlot: '7', slots: { 7: {}, 9: {} } })
  const models = ctx.tools.get('list_antigravity_models')
  await models.execute({ slot: '7' }, exec)
  await models.execute({ slot: '9' }, exec)
  await assert.rejects(
    ctx.tools.get('antigravity').execute({ description: 'x', prompt: 'y', model: 'gemini-4-neon' }, exec),
    /No cached slot lists it — call list_antigravity_models with `slot: "7"` and `refresh: true`/,
  )
})

test('single-account refusal never invents a slot name', async () => {
  const ctx = makeCtx('gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n')
  apply(ctx, { command: launcher })
  await ctx.tools.get('list_antigravity_models').execute({}, exec)
  await assert.rejects(
    ctx.tools.get('antigravity').execute({ description: 'x', prompt: 'y', model: 'gemini-4-neon' }, exec),
    /this account does not offer model "gemini-4-neon"/,
  )
})

test('advisory models config never blocks a delegation', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 7: { models: ['gemini-4-hydrogen'] } } })
  await ctx.tools.get('antigravity').execute(
    { description: 'x', prompt: 'y', model: 'gemini-4-neon' },
    exec,
  )
  assert.equal(ctx.activations.length, 1)
})

test('without any known listing the delegation is still attempted', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 7: {} } })
  await ctx.tools.get('antigravity').execute(
    { description: 'x', prompt: 'y', model: 'gemini-4-neon' },
    exec,
  )
  assert.equal(ctx.activations.length, 1)
})

test('base and effort-suffixed ids cover one another in both directions', async () => {
  const ctx = makeCtx('gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n')
  apply(ctx, { command: launcher, defaultSlot: '7', slots: { 7: {} } })
  await ctx.tools.get('list_antigravity_models').execute({ slot: '7' }, exec)
  for (const model of ['gemini-4-hydrogen', 'gemini-4-hydrogen-low']) {
    await ctx.tools.get('antigravity').execute({ description: 'x', prompt: 'y', model }, exec)
  }
  assert.equal(ctx.activations.length, 2)
  // An effort the listing does not advertise is refused, not silently downgraded.
  await assert.rejects(
    ctx.tools.get('antigravity').execute(
      { description: 'x', prompt: 'y', model: 'gemini-4-hydrogen-high' },
      exec,
    ),
    /"high" is not available/,
  )
  // A truncated base id must not match by prefix.
  await assert.rejects(
    ctx.tools.get('antigravity').execute({ description: 'x', prompt: 'y', model: 'gemini-4' }, exec),
    /does not offer model "gemini-4"/,
  )
})

test('an effort the model does not offer is refused with the available list', async () => {
  const opus = [
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  ].join('\n')
  const ctx = makeCtx(opus)
  apply(ctx, { command: launcher, defaultSlot: '9', slots: { 9: {} } })
  await ctx.tools.get('list_antigravity_models').execute({ slot: '9' }, exec)

  await assert.rejects(
    ctx.tools.get('antigravity').execute(
      { description: 'x', prompt: 'y', model: 'claude-opus-5-5', effort: 'xhigh' },
      exec,
    ),
    /offers model "claude-opus-5-5" with effort low \| medium \| high; "xhigh" is not available/,
  )
  // A suffixed id names the same unavailable effort.
  await assert.rejects(
    ctx.tools.get('antigravity').execute(
      { description: 'x', prompt: 'y', model: 'claude-opus-5-5-xhigh' },
      exec,
    ),
    /"xhigh" is not available/,
  )
  assert.equal(ctx.activations.length, 0)

  await ctx.tools.get('antigravity').execute(
    { description: 'x', prompt: 'y', model: 'claude-opus-5-5', effort: 'high' },
    exec,
  )
  assert.equal(ctx.activations.length, 1)
})

test('cwd is confined to the host workspace unless the operator opts out', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 9: {} } })
  const tool = ctx.tools.get('antigravity')
  await assert.rejects(
    tool.execute({ description: 'x', prompt: 'y', cwd: '/etc' }, exec),
    /outside the session workspace/,
  )
  await tool.execute({ description: 'x', prompt: 'y', cwd: 'sub/dir' }, exec)
  assert.equal(ctx.activations.length, 1)
})

test('invalid slot ids are rejected at config time', () => {
  const ctx = makeCtx()
  assert.throws(() => apply(ctx, { command: launcher, slots: { '../evil': {} } }), /must match/)
})

test('cwd is checked against the session working directory when the service exists', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 9: {} } })
  const tool = ctx.tools.get('antigravity')
  await tool.execute({ description: 'x', prompt: 'y', cwd: 'sub' }, exec)
  assert.equal(ctx.activations.length, 1)
})

test('a dot-prefixed sibling directory is not treated as an escape', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, slots: { 9: {} } })
  await ctx.tools.get('antigravity').execute({ description: 'x', prompt: 'y', cwd: '..dots' }, exec)
  assert.equal(ctx.activations.length, 1)
})
