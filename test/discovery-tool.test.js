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
  const ctx = {
    providers,
    tools,
    registered: tools,
    spawns,
    subagents: {
      registerProvider(provider) {
        providers.set(provider.name, provider)
      },
      getProvider(name) {
        return providers.get(name)
      },
      async startActivation() {
        return { name: 'agent-1' }
      },
    },
    subprocess: {
      spawn(spec) {
        spawns.push(spec)
        const stdout = new EventEmitter()
        const stderr = new EventEmitter()
        queueMicrotask(() => {
          stdout.emit('data', Buffer.from(listing))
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

test('no argument summarizes slots without probing any account', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: launcher, defaultSlot: '9', slots: { 2: { model: 'gemini-4-hydrogen', effort: 'medium' }, 9: {} } })
  const text = await ctx.tools.get('list_antigravity_models').execute({}, exec)
  assert.match(text, /slot 2: default model gemini-4-hydrogen, effort medium; not queried yet/)
  assert.match(text, /slot 9: default agy defaults/)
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
  assert.match(text, /^slot default — 3 models/)
  assert.equal(ctx.spawns[0].env.AGY_SLOT, undefined)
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
    /antigravity: .*not an executable file/i,
  )
})
