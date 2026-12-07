import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { buildArgs, resolveConfig } from '../lib/config.js'

/** Minimal stand-in for the Cordis context the bundle receives. */
function makeCtx() {
  const providers = new Map()
  const tools = new Map()
  const activations = []
  const warnings = []
  const ctx = {
    providers,
    tools,
    activations,
    warnings,
    subagents: {
      registerProvider(provider) {
        providers.set(provider.name, provider)
      },
      getProvider(name) {
        return providers.get(name)
      },
      async startActivation(request) {
        activations.push(request)
        return { name: 'agent-1' }
      },
    },
    subprocess: {
      spawn() {
        throw new Error('spawn is not used in these tests')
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
    logger: {
      debug() {},
      warn(message) {
        warnings.push(message)
      },
    },
  }
  return ctx
}

test('no slots: registers one implicit provider that leaves AGY_SLOT unset', () => {
  const ctx = makeCtx()
  apply(ctx, { command: 'agy' })

  assert.deepEqual([...ctx.providers.keys()], ['agy-default'])
  const provider = ctx.providers.get('agy-default')
  assert.equal(provider.capabilities.agentOptions, true)
  assert.equal('AGY_SLOT' in provider.env, false)
  // 本机没装 agy 时解析器会告警，但不应出现 agy-acc 的误配置告警
  assert.equal(ctx.warnings.some(w => w.includes('agy-acc')), false)
})

test('no slots: the tool works when the call omits slot', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: 'agy' })
  const tool = ctx.tools.get('antigravity')

  await tool.execute(
    { description: 'check', prompt: 'say hi' },
    { agent: { name: 'lead' }, signal: new AbortController().signal },
  )

  assert.equal(ctx.activations.length, 1)
  assert.equal(ctx.activations[0].provider, 'agy-default')
  assert.equal(ctx.activations[0].agentOptions, undefined)
})

test('no slots: explicit slot is rejected with a single-account hint', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: 'agy' })
  const tool = ctx.tools.get('antigravity')

  await assert.rejects(
    tool.execute(
      { description: 'check', prompt: 'say hi', slot: '2' },
      { agent: {}, signal: new AbortController().signal },
    ),
    /configures no slots/,
  )
})

test('slots configured: one provider per slot with AGY_SLOT set', () => {
  const ctx = makeCtx()
  apply(ctx, { command: 'agy-acc', slots: { 2: { model: 'gemini-4-hydrogen' }, 4: {} } })

  assert.deepEqual([...ctx.providers.keys()].sort(), ['agy-2', 'agy-4'])
  assert.equal(ctx.providers.get('agy-2').env.AGY_SLOT, '2')
  assert.equal(ctx.providers.get('agy-4').env.AGY_SLOT, '4')
})

test('slots configured: omitting slot picks defaultSlot', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: 'agy-acc', defaultSlot: '4', slots: { 2: {}, 4: {} } })
  const tool = ctx.tools.get('antigravity')

  await tool.execute(
    { description: 'check', prompt: 'say hi' },
    { agent: {}, signal: new AbortController().signal },
  )
  assert.equal(ctx.activations[0].provider, 'agy-4')
})

test('buildArgs for the implicit slot carries no model or effort', () => {
  const config = resolveConfig({ command: 'agy' })
  assert.deepEqual(
    buildArgs(config, 'default', 'hi'),
    ['--print', 'hi', '--output-format', 'stream-json', '--dangerously-skip-permissions'],
  )
})

test('no slots + command agy-acc: warns instead of failing at delegation time', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acc-test-'))
  const bin = join(dir, 'agy-acc')
  writeFileSync(bin, '#!/bin/sh\nexit 0\n')
  chmodSync(bin, 0o755)

  try {
    const ctx = makeCtx()
    apply(ctx, { command: bin })
    assert.deepEqual([...ctx.providers.keys()], ['agy-default'])
    assert.ok(
      ctx.warnings.some(message => message.includes('agy-acc') && message.includes('AGY_SLOT')),
      `expected an agy-acc warning, got: ${JSON.stringify(ctx.warnings)}`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
