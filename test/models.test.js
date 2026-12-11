import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { createCatalog, formatCatalog, groupModels, parseModels } from '../lib/models.js'

const LISTING = [
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
].join('\n')

test('parseModels keeps id/display pairs and drops log noise', () => {
  const rows = parseModels('Fetching available models...\nWARNING: relay slow\n\n' + LISTING + '\n')
  assert.equal(rows.length, 8)
  assert.deepEqual(rows[0], { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' })
  assert.deepEqual(rows.at(-1), { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' })
})

test('parseModels tolerates id-only output and deduplicates', () => {
  assert.deepEqual(parseModels('model-a\nmodel-a\nmodel-b\n'), [
    { id: 'model-a', name: 'model-a' },
    { id: 'model-b', name: 'model-b' },
  ])
  assert.deepEqual(parseModels(''), [])
})

test('groupModels folds effort suffixes into one base row', () => {
  const { groups, singles } = groupModels(parseModels(LISTING))
  const hydrogen = groups.find(group => group.base === 'gemini-4-hydrogen')
  assert.equal(hydrogen.name, 'Gemini 4 Hydrogen')
  assert.deepEqual(hydrogen.models.map(model => model.effort), ['low', 'medium', 'high'])
  // Family variants are not efforts: they keep their own ids.
  assert.deepEqual(singles.map(row => row.id), [
    'gemini-pro-orchestrator',
    'gemini-pro-orchestrator-neon',
  ])
})

test('formatCatalog renders usable base ids, efforts, and the pass-through hint', () => {
  const text = formatCatalog('9', parseModels(LISTING), { cached: true, ageMs: 4000 })
  assert.match(text, /^slot 9 — 8 models \(cached, 4s ago\)/)
  assert.match(text, /gemini-4-hydrogen — Gemini 4 Hydrogen — effort: low \| medium \| high/)
  assert.match(text, /gemini-pro-orchestrator-neon — Orchestrator \(Neon\)/)
  assert.match(text, /model: "gemini-4-hydrogen", effort: "high"/)
})

test('an empty listing points at the right login command for the launcher', () => {
  assert.match(formatCatalog('default', [], { command: '/usr/local/bin/agy' }), /check it with `agy login`/)
  assert.match(formatCatalog('9', [], { command: '/opt/gacc/agy-acc' }), /agy-acc 9 --check/)
})

test('formatCatalog explains an empty listing instead of rendering nothing', () => {
  const text = formatCatalog('9', [], { exitCode: 1, stderr: 'not logged in\n', command: 'agy-acc' })
  assert.match(text, /no models returned/)
  assert.match(text, /agy-acc 9 --check/)
  assert.match(text, /exited 1/)
  assert.match(text, /Last stderr line: not logged in/)
})

/** Spawn stand-in that replays one listing and counts invocations. */
function fakeRunner(listing) {
  const calls = []
  const spawn = spec => {
    calls.push(spec)
    const handlers = []
    const child = {
      stdout: { on: (event, handler) => { if (event === 'data') handlers.push(handler) } },
      stderr: { on: () => {} },
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate() {},
    }
    // Deliver before the resolved `done` continuation runs.
    queueMicrotask(() => {
      for (const handler of handlers) handler(Buffer.from(listing))
    })
    return child
  }
  return { spawn, calls }
}

test('createCatalog caches per slot, deduplicates, and refreshes on demand', async () => {
  const runner = fakeRunner(LISTING)
  let clock = 1000
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy-acc',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 1000,
    timeoutMs: 5000,
    ttlMs: 10_000,
    now: () => clock,
  })
  const first = await catalog.read({ key: '9', env: { AGY_SLOT: '9' } })
  assert.equal(first.cached, false)
  assert.equal(first.entries.length, 8)
  assert.equal(runner.calls.length, 1)
  assert.equal(runner.calls[0].argv[0], 'agy-acc')
  assert.deepEqual(runner.calls[0].argv.slice(1), ['models'])
  assert.equal(runner.calls[0].env.AGY_SLOT, '9')

  clock += 2000
  const second = await catalog.read({ key: '9', env: { AGY_SLOT: '9' } })
  assert.equal(second.cached, true)
  assert.equal(second.ageMs, 2000)
  assert.equal(runner.calls.length, 1)

  // A different slot is a different cache entry.
  await catalog.read({ key: '2', env: { AGY_SLOT: '2' } })
  assert.equal(runner.calls.length, 2)

  await catalog.read({ key: '9', env: { AGY_SLOT: '9' }, refresh: true })
  assert.equal(runner.calls.length, 3)

  clock += 11_000
  const stale = await catalog.read({ key: '9', env: { AGY_SLOT: '9' } })
  assert.equal(stale.cached, false)
  assert.equal(runner.calls.length, 4)
})

test('concurrent reads share one probe', async () => {
  const runner = fakeRunner(LISTING)
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 1000,
    timeoutMs: 5000,
    ttlMs: 10_000,
  })
  const [left, right] = await Promise.all([
    catalog.read({ key: 'default', env: {} }),
    catalog.read({ key: 'default', env: {} }),
  ])
  assert.equal(runner.calls.length, 1)
  assert.equal(left.entries.length, 8)
  assert.equal(right.entries.length, 8)
})

test('configured model lists are advisory config, deduplicated and non-blocking', () => {
  const config = resolveConfig({
    models: ['gemini-4-hydrogen', 'gemini-4-hydrogen', 7, ' '],
    slots: { 9: { model: 'gemini-4-hydrogen', models: ['claude-opus-5-5', 'claude-opus-5-5'] } },
  })
  assert.deepEqual(config.models, ['gemini-4-hydrogen'])
  assert.deepEqual(config.slots['9'].models, ['claude-opus-5-5'])
  assert.equal(config.slots['9'].model, 'gemini-4-hydrogen')
  // A slot writing `false` still resolves to an empty list, not a crash.
  assert.deepEqual(resolveConfig({ slots: { 2: { models: false } } }).slots['2'].models, [])
})
