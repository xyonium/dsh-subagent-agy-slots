import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { buildArgs, resolveConfig } from '../lib/config.js'
import { startAntigravityRun } from '../lib/run.js'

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
  // 显式置 undefined：清掉宿主可能残留的 AGY_SLOT（seam 以 undefined 为墓碑）
  assert.equal(provider.env.AGY_SLOT, undefined)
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
    ['--print=hi', '--output-format', 'stream-json', '--disable-slash-commands', '--dangerously-skip-permissions'],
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

test('a dash-leading prompt is bound to --print= instead of parsed as a flag', () => {
  const config = resolveConfig({ command: 'agy' })
  assert.deepEqual(
    buildArgs(config, 'default', '--help'),
    ['--print=--help', '--output-format', 'stream-json', '--disable-slash-commands', '--dangerously-skip-permissions'],
  )
})

test('invalid effort or mode fails loudly at argv construction', () => {
  const config = resolveConfig({ command: 'agy' })
  assert.throws(() => buildArgs(config, 'default', 'hi', { effort: 'ultra' }), /not one of/)
  assert.throws(() => buildArgs(config, 'default', 'hi', { mode: 'Plan' }), /not one of/)
})

test('mode is forwarded to the activation so plan can reach the provider', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: 'agy' })
  const tool = ctx.tools.get('antigravity')
  await tool.execute(
    { description: 'review', prompt: 'read only', mode: 'plan' },
    { agent: {}, signal: new AbortController().signal },
  )
  assert.equal(ctx.activations[0].mode, 'plan')
})

test('non-string slot is rejected instead of silently using the default', async () => {
  const ctx = makeCtx()
  apply(ctx, { command: 'agy' })
  const tool = ctx.tools.get('antigravity')
  await assert.rejects(
    tool.execute(
      { description: 'x', prompt: 'y', slot: 2 },
      { agent: {}, signal: new AbortController().signal },
    ),
    /"slot" must be a string/,
  )
})

test('spawn gets --print= and no stdin pipe; dispose settles without hanging', async () => {
  let captured
  const child = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    done: Promise.resolve({ exitCode: 0, signal: null }),
    waitForExit: async () => true,
    terminate() {},
  }
  const run = startAntigravityRun(
    { prompt: [{ type: 'text', text: 'hi' }], signal: new AbortController().signal },
    {
      command: 'agy',
      args: ['--print=hi', '--output-format', 'stream-json'],
      cwd: process.cwd(),
      env: {},
      graceMs: 20,
      timeoutMs: 500,
      spawn: spec => {
        captured = spec
        return child
      },
    },
  )
  assert.equal(captured.stdio.stdin, 'ignore')
  assert.equal(captured.argv[0], 'agy')
  assert.equal(captured.argv[1], '--print=hi')
  await run.dispose()
  const result = await run.result
  assert.equal(result.stopReason, 'aborted')
})

test('non-string env values are dropped instead of crashing spawn', () => {
  const config = resolveConfig({ command: 'agy', env: { OK: '1', PORT: 8080, FLAG: true } })
  assert.deepEqual(config.env, { OK: '1' })
})

test('mode: plan reaches argv as --mode plan and never gets skip-permissions', () => {
  const config = resolveConfig({ command: 'agy', skipPermissions: true })
  const args = buildArgs(config, 'default', 'hi', { mode: 'plan' })
  assert.deepEqual(args, ['--print=hi', '--output-format', 'stream-json', '--disable-slash-commands', '--mode=plan'])
  assert.equal(args.includes('--dangerously-skip-permissions'), false)
})

test('an effort-suffixed model id wins over the slot default effort', () => {
  const config = resolveConfig({ command: 'agy', slots: { 9: { model: 'gemini-4-hydrogen', effort: 'medium' } } })
  assert.deepEqual(
    buildArgs(config, '9', 'hi', { model: 'gemini-4-hydrogen-xhigh' }),
    ['--print=hi', '--output-format', 'stream-json', '--disable-slash-commands', '--model=gemini-4-hydrogen', '--effort=xhigh', '--dangerously-skip-permissions'],
  )
  // An explicit effort still wins, and the suffix is dropped so agy never sees both.
  assert.deepEqual(
    buildArgs(config, '9', 'hi', { model: 'gemini-4-hydrogen-xhigh', effort: 'low' }),
    ['--print=hi', '--output-format', 'stream-json', '--disable-slash-commands', '--model=gemini-4-hydrogen', '--effort=low', '--dangerously-skip-permissions'],
  )
  // Family variants that merely look like efforts are not stripped.
  assert.deepEqual(
    buildArgs(config, '9', 'hi', { model: 'gemini-pro-orchestrator-neon' }),
    // A call model does not inherit the slot's effort: agy rejects unsupported pairs.
    ['--print=hi', '--output-format', 'stream-json', '--disable-slash-commands', '--model=gemini-pro-orchestrator-neon', '--dangerously-skip-permissions'],
  )
  // A plain model still gets the slot default.
  assert.deepEqual(
    buildArgs(config, '9', 'hi', { model: 'claude-opus-5-5' }),
    ['--print=hi', '--output-format', 'stream-json', '--disable-slash-commands', '--model=claude-opus-5-5', '--dangerously-skip-permissions'],
  )
})

test('effort precedence follows the layer that supplied the model', () => {
  const argv = (config, slot, overrides = {}) => buildArgs(config, slot, 'hi', overrides)
    .filter(arg => arg !== '--disable-slash-commands').slice(3)

  // Plugin-wide suffixed model must not beat an explicit slot effort.
  assert.deepEqual(
    argv(resolveConfig({ command: 'agy', model: 'gemini-4-hydrogen-xhigh', slots: { 9: { effort: 'low' } } }), '9'),
    ['--model=gemini-4-hydrogen', '--effort=low', '--dangerously-skip-permissions'],
  )
  // A slot model's suffix names the effort when the slot sets none.
  assert.deepEqual(
    argv(resolveConfig({ command: 'agy', slots: { 9: { model: 'gemini-4-hydrogen-xhigh' } } }), '9'),
    ['--model=gemini-4-hydrogen', '--effort=xhigh', '--dangerously-skip-permissions'],
  )
  // A plugin-wide suffixed model still supplies its effort.
  assert.deepEqual(
    argv(resolveConfig({ command: 'agy', model: 'gemini-4-hydrogen-xhigh' }), 'default'),
    ['--model=gemini-4-hydrogen', '--effort=xhigh', '--dangerously-skip-permissions'],
  )
})

test('a model id can never be a flag for the wrapper', () => {
  const config = resolveConfig({ command: 'agy-acc', slots: { 9: {} } })
  for (const model of ['--shell', '--slot-login', '-x', 'a b']) {
    assert.throws(
      () => buildArgs(config, '9', 'hi', { model }),
      /is not a valid model id/,
    )
  }
  assert.deepEqual(
    buildArgs(config, '9', 'hi', { model: 'gemini-4-neon' }),
    ['--print=hi', '--output-format', 'stream-json', '--disable-slash-commands', '--model=gemini-4-neon', '--dangerously-skip-permissions'],
  )
})

test("a slot default model's effort suffix never leaks onto the call model", () => {
  const config = resolveConfig({ command: 'agy', slots: { 9: { model: 'gemini-4-hydrogen-xhigh' } } })
  assert.deepEqual(
    buildArgs(config, '9', 'hi', { model: 'claude-opus-5-5' }),
    ['--print=hi', '--output-format', 'stream-json', '--disable-slash-commands', '--model=claude-opus-5-5', '--dangerously-skip-permissions'],
  )
})

test('plan mode refuses permission flags smuggled through extraArgs', () => {
  const config = resolveConfig({
    command: 'agy',
    skipPermissions: true,
    extraArgs: ['--dangerously-skip-permissions', '--verbose'],
  })
  assert.throws(() => buildArgs(config, 'default', 'hi', { mode: 'plan' }), /extraArgs may not carry/)
})

test('a plan-locked slot refuses a caller mode override', () => {
  const config = resolveConfig({ command: 'agy', slots: { 9: { mode: 'plan' } } })
  assert.throws(() => buildArgs(config, '9', 'hi', { mode: 'auto' }), /not allowed: this slot runs in plan mode/)
  assert.deepEqual(
    buildArgs(config, '9', 'hi', {}).slice(-1),
    ['--mode=plan'],
  )
})

test('single-dash Go flags cannot smuggle a plan escape through extraArgs', () => {
  const config = resolveConfig({
    command: 'agy',
    skipPermissions: true,
    extraArgs: ['-dangerously-skip-permissions', '--verbose'],
  })
  assert.throws(() => buildArgs(config, 'default', 'hi', { mode: 'plan' }), /extraArgs may not carry/)
})
