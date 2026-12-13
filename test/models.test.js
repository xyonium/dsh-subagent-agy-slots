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
  // The example is derived from the first grouped row, not hardcoded.
  assert.match(text, /antigravity\(\{ model: "[a-z0-9.-]+", effort: "[a-z]+" \}\)/)
})

test('the diagnostic prefers an auth line over log spam and stays short', () => {
  const stderr = [
    'I1211 16:27:36.250284  226 server.go:5749] Waiting for migrations',
    'W1211 16:27:36.250399  107 cache.go:272] error getting token source: You are not logged into Antigravity.',
    'E1211 16:27:36.250499  107 file_watcher.go:194] skipping empty or temp file:',
  ].join('\n')
  const text = formatCatalog('default', [], { command: '/usr/local/bin/agy', exitCode: 1, stderr })
  assert.match(text, /Diagnostic: W1211 .*You are not logged into Antigravity\./)
  assert.match(text, /`agy models` exited 1/)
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
  assert.match(text, /Diagnostic: not logged in/)
})

/** Spawn stand-in that replays one listing, honours abort, and counts invocations. */
function fakeRunner(listing, stderr = '', options = {}) {
  const calls = []
  const spawn = spec => {
    calls.push(spec)
    const handlers = { out: [], err: [] }
    let finish
    const done = new Promise(resolve => { finish = resolve })
    const child = {
      stdout: {
        on: (event, handler) => { if (event === 'data') handlers.out.push(handler) },
        off: () => {},
      },
      stderr: {
        on: (event, handler) => { if (event === 'data') handlers.err.push(handler) },
        off: () => {},
      },
      done,
      terminate() {
        if (options.terminateNoop === true) return
        finish({ exitCode: null, signal: 'SIGTERM' })
      },
    }
    // The real provider resolves `done` with a signal outcome on abort.
    spec.signal?.addEventListener?.('abort', () => {
      if (options.terminateNoop === true) return
      finish({ exitCode: null, signal: 'SIGTERM' })
    })
    if (options.hang !== true) setTimeout(() => {
      for (const chunk of Array.isArray(listing) ? listing : [listing]) {
        for (const handler of handlers.out) handler(Buffer.from(chunk))
      }
      for (const chunk of Array.isArray(stderr) ? stderr : [stderr]) {
        for (const handler of handlers.err) handler(Buffer.from(chunk))
      }
      finish({ exitCode: options.exitCode ?? 0, signal: options.signal ?? null })
    }, options.delayMs ?? 0)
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

test('the stderr sample keeps the early auth failure even when noise follows', async () => {
  const noise = 'E1211 file_watcher.go:194] skipping empty or temp file:\n'.repeat(120)
  const runner = fakeRunner(
    [],
    ['W1211 cache.go:272] error getting token source: You are not logged into Antigravity.\n', noise],
  )
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 1000,
    timeoutMs: 5000,
    ttlMs: 10_000,
  })
  const result = await catalog.read({ key: 'default', env: {} })
  assert.equal(result.entries.length, 0)
  assert.match(result.stderr, /You are not logged into Antigravity/)
  assert.ok(result.stderr.length <= 4096 + 1024 + 1, `stderr sample grew to ${result.stderr.length}`)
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

test('one caller aborting does not poison the listing for another caller', async () => {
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
  const leaving = new AbortController()
  const waiting = new AbortController()
  const first = catalog.read({ key: '9', env: {}, signal: leaving.signal })
  const second = catalog.read({ key: '9', env: {}, signal: waiting.signal })
  leaving.abort()
  await assert.rejects(first, /abort/i)
  const result = await second
  assert.equal(result.entries.length, 8)
  assert.equal(runner.calls.length, 1)
  // The probe was never cancelled, so its result is cached for the next caller.
  const third = await catalog.read({ key: '9', env: {} })
  assert.equal(third.cached, true)
  assert.equal(runner.calls.length, 1)
})

test('a failed listing (exit 75) is not cached as an empty catalog', async () => {
  const runner = fakeRunner('', '', { exitCode: 75 })
  let clock = 0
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
  const first = await catalog.read({ key: '9', env: {} })
  assert.equal(first.entries.length, 0)
  assert.equal(first.exitCode, 75)
  clock += 1000
  await catalog.read({ key: '9', env: {} })
  assert.equal(runner.calls.length, 2)
})

test('peek hides an expired entry and clear() drops in-flight results', async () => {
  const runner = fakeRunner(LISTING)
  let clock = 0
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 1000,
    timeoutMs: 5000,
    ttlMs: 5000,
    now: () => clock,
  })
  await catalog.read({ key: '9', env: {} })
  assert.equal(catalog.peek('9').entries.length, 8)
  clock += 6000
  assert.equal(catalog.peek('9'), undefined)

  const inflight = catalog.read({ key: '2', env: {}, refresh: true })
  catalog.clear()
  // Teardown cancels the outstanding probe, so its caller is cancelled too.
  await assert.rejects(inflight, /abort/i)
  assert.equal(catalog.peek('2'), undefined)
})

test('a busy slot is reported as contention, not as a missing login', () => {
  const text = formatCatalog('9', [], { command: 'agy-acc', exitCode: 75 })
  assert.match(text, /busy with another agy process/)
  assert.match(text, /AGY_SLOT_LOCK_PER_SLOT/)
  assert.equal(text.includes('logged in'), false)
})

test('an aborted caller never starts a probe or reads cached data', async () => {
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
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(catalog.read({ key: '9', env: {}, signal: aborted.signal }), /abort/i)
  assert.equal(runner.calls.length, 0)

  // Warm the cache, then abort: the cached row must not be returned either.
  await catalog.read({ key: '9', env: {} })
  await assert.rejects(catalog.read({ key: '9', env: {}, signal: aborted.signal }), /abort/i)
  assert.equal(runner.calls.length, 1)
})

test('clear() aborts an outstanding probe instead of letting it hold the slot', async () => {
  let captured
  const catalog = createCatalog({
    spawn: spec => {
      captured = spec
      return {
        stdout: { on() {}, off() {} },
        stderr: { on() {}, off() {} },
        done: new Promise(() => {}),
        terminate() {},
      }
    },
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 1000,
    timeoutMs: 5000,
    ttlMs: 10_000,
  })
  catalog.read({ key: '9', env: {} }).catch(() => {})
  assert.equal(captured.signal.aborted, false)
  catalog.clear()
  assert.equal(captured.signal.aborted, true)
})

test('a cached empty listing still says that it is cached', () => {
  const text = formatCatalog('9', [], { cached: true, ageMs: 30_000, exitCode: 0 })
  assert.match(text, /no models returned \(cached, 30s ago\)/)
})

test('aborting the last caller stops the probe instead of holding the slot', async () => {
  const runner = fakeRunner(LISTING, '', { delayMs: 200 })
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 100,
    timeoutMs: 5000,
    ttlMs: 10_000,
  })
  const controller = new AbortController()
  const call = catalog.read({ key: '9', env: {}, signal: controller.signal })
  controller.abort()
  await assert.rejects(call, /abort/i)
  assert.equal(runner.calls[0].signal.aborted, true)
  // The slot is free again: the next call starts a fresh probe.
  await catalog.read({ key: '9', env: {} })
  assert.equal(runner.calls.length, 2)
})

test('a signalled probe reports the signal instead of a missing login', async () => {
  const runner = fakeRunner([], '', { exitCode: null, signal: 'SIGKILL' })
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 100,
    timeoutMs: 5000,
    ttlMs: 10_000,
  })
  const result = await catalog.read({ key: '9', env: {} })
  assert.equal(result.entries.length, 0)
  assert.equal(result.signal, 'SIGKILL')
  const text = formatCatalog('9', result.entries, result)
  assert.match(text, /terminated by SIGKILL/)
})

test('partial output from a failed probe is not presented as a catalog', async () => {
  const runner = fakeRunner(['gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n'], '', { exitCode: 1 })
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 100,
    timeoutMs: 5000,
    ttlMs: 10_000,
  })
  const result = await catalog.read({ key: '9', env: {} })
  assert.equal(result.entries.length, 0)
  assert.match(formatCatalog('9', result.entries, result), /exited 1/)
})

test('modelsTtlMs: 0 disables the cache entirely', async () => {
  const runner = fakeRunner(LISTING)
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 100,
    timeoutMs: 5000,
    ttlMs: 0,
  })
  await catalog.read({ key: '9', env: {} })
  assert.equal(catalog.peek('9'), undefined)
  await catalog.read({ key: '9', env: {} })
  assert.equal(runner.calls.length, 2)
})

test('single-account listings never invent a slot name', () => {
  const text = formatCatalog('default', parseModels(LISTING), { command: '/usr/bin/agy', scope: 'account' })
  assert.match(text, /^account — 8 models \(live\)/)
  assert.equal(text.includes('slot default'), false)
})

test('a timeout reports the deadline, not AbortError', async () => {
  const runner = fakeRunner([], '', { hang: true })
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 50,
    timeoutMs: 20,
    ttlMs: 10_000,
  })
  await assert.rejects(catalog.read({ key: '9', env: {} }), /did not answer within/)
})

test('a read right after the last caller aborts starts a fresh probe', async () => {
  const runner = fakeRunner(LISTING, '', { delayMs: 250 })
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 100,
    timeoutMs: 5000,
    ttlMs: 10_000,
  })
  const controller = new AbortController()
  const first = catalog.read({ key: '9', env: {}, signal: controller.signal })
  controller.abort()
  // The dying probe must not be handed to the next caller.
  const second = catalog.read({ key: '9', env: {}, refresh: true })
  await assert.rejects(first, /abort/i)
  const result = await second
  assert.equal(result.entries.length, 8)
  assert.equal(runner.calls.length, 2)
})

test('teardown settles a caller even when the child never exits', async () => {
  const runner = fakeRunner([], '', { hang: true, terminateNoop: true })
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 100,
    timeoutMs: 60_000,
    ttlMs: 10_000,
  })
  const call = catalog.read({ key: '9', env: {} })
  catalog.clear()
  await assert.rejects(call, /abort/i)
})

test('oversized stdout is truncated and never cached', async () => {
  const huge = 'x'.repeat(300 * 1024)
  const runner = fakeRunner([huge, '\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n'])
  const catalog = createCatalog({
    spawn: runner.spawn,
    command: 'agy',
    args: ['models'],
    cwd: '/tmp',
    graceMs: 100,
    timeoutMs: 5000,
    ttlMs: 10_000,
  })
  const result = await catalog.read({ key: '9', env: {} })
  assert.equal(result.truncated, true)
  assert.equal(result.entries.length, 0)
  assert.equal(catalog.peek('9'), undefined)
})

test('an authoritative empty or failed refresh drops the stale cache', async () => {
  let exitCode = 0
  let listing = 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n'
  const calls = []
  const spawn = spec => {
    calls.push(spec)
    const handlers = { out: [], err: [] }
    let finish
    const done = new Promise(resolve => { finish = resolve })
    const child = {
      stdout: { on: (e, h) => { if (e === 'data') handlers.out.push(h) }, off() {} },
      stderr: { on: (e, h) => { if (e === 'data') handlers.err.push(h) }, off() {} },
      done,
      terminate() { finish({ exitCode: null, signal: 'SIGTERM' }) },
    }
    setTimeout(() => {
      for (const h of handlers.out) h(Buffer.from(listing))
      finish({ exitCode, signal: null })
    }, 0)
    return child
  }
  const catalog = createCatalog({
    spawn, command: 'agy', args: ['models'], cwd: '/tmp', graceMs: 100, timeoutMs: 5000, ttlMs: 60_000,
  })
  await catalog.read({ key: '9', env: {} })
  assert.equal(catalog.peek('9').entries.length, 1)

  // The account logs out: the refresh fails authoritatively.
  listing = ''
  exitCode = 1
  const refreshed = await catalog.read({ key: '9', env: {}, refresh: true })
  assert.equal(refreshed.entries.length, 0)
  assert.equal(catalog.peek('9'), undefined)

  // The next call probes again instead of resurrecting the old list.
  await catalog.read({ key: '9', env: {} })
  assert.equal(calls.length, 3)
})
