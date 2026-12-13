import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import { startAntigravityRun } from '../lib/run.js'

/** Wire a controllable child handle into one run. */
function harness({ timeoutMs = 1000, controller = new AbortController(), slotLabel = '7', mode = undefined } = {}) {
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  let settleDone
  const done = new Promise(resolve => {
    settleDone = resolve
  })
  const handle = {
    stdout,
    stderr,
    done,
    waitForExit: async () => true,
    terminate() {},
  }
  const run = startAntigravityRun(
    { prompt: [{ type: 'text', text: 'hi' }], signal: controller.signal },
    {
      command: 'agy',
      args: ['--print=hi'],
      cwd: process.cwd(),
      env: {},
      graceMs: 20,
      timeoutMs,
      ...(slotLabel == null ? {} : { slotLabel }),
      ...(mode === undefined ? {} : { mode }),
      spawn: () => handle,
    },
  )
  return {
    run,
    stdout,
    finish: (exitCode = 0) => settleDone({ exitCode, signal: null }),
    abort: () => controller.abort(),
  }
}

test('an oversized stdout line is dropped whole, not the frame after it', async () => {
  const h = harness()
  h.stdout.emit('data', Buffer.from('x'.repeat(1_100_000)))
  h.stdout.emit(
    'data',
    Buffer.from(`\n${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'OK' } })}\n`),
  )
  h.finish(0)
  const result = await h.run.result
  assert.equal(result.stopReason, 'completed')
  assert.deepEqual(result.output, [{ type: 'text', text: 'OK' }])
})

test('a trailing result frame without a newline is still parsed', async () => {
  const h = harness()
  h.stdout.emit(
    'data',
    Buffer.from(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'TAIL' } })),
  )
  h.finish(0)
  const result = await h.run.result
  assert.equal(result.stopReason, 'completed')
  assert.deepEqual(result.output, [{ type: 'text', text: 'TAIL' }])
})

test('a non-zero exit reports its exit code', async () => {
  const h = harness()
  h.finish(3)
  const result = await h.run.result
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic, /exitCode: 3/)
})

test('an abort before the child answers settles as aborted', async () => {
  const h = harness()
  h.abort()
  const result = await h.run.result
  assert.equal(result.stopReason, 'aborted')
})

test('a delegation past timeoutMs reports the timeout diagnostic', async () => {
  const h = harness({ timeoutMs: 10 })
  const result = await h.run.result
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic, /timeout/)
  assert.match(result.diagnostic, /raise timeoutMs/)
})

test('a terminal ERROR frame surfaces the CLI sentence and the slot', async () => {
  const h = harness()
  h.stdout.emit('data', Buffer.from(`${JSON.stringify({
    event: 'result',
    result: {
      status: 'ERROR',
      response: '',
      error: 'invalid model selection (--model "gemini-4-neon"): model gemini-4-neon is not recognized as a known model in settings\nAvailable models:\n  Gemini 4 Hydrogen (High)',
    },
  })}\n`))
  h.finish(1)
  const result = await h.run.result
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic, /category: model-selection/)
  assert.match(result.diagnostic, /slot: 7/)
  assert.match(result.diagnostic, /detail: invalid model selection/)
  assert.match(result.diagnostic, /retry with a listed combination/)
  assert.equal(result.diagnostic.includes('\n'), false)
})

test('single-account failures do not invent a slot label', async () => {
  const h = harness({ slotLabel: null })
  h.stdout.emit('data', Buffer.from(`${JSON.stringify({
    event: 'result',
    result: { status: 'ERROR', response: '', error: 'invalid model selection: nope' },
  })}\n`))
  h.finish(1)
  const result = await h.run.result
  assert.match(result.diagnostic, /category: model-selection/)
  assert.equal(result.diagnostic.includes('slot:'), false)
})

test('agy finished_reason interrupted maps to aborted, print_timeout to timeout', async () => {
  const interrupted = harness()
  interrupted.stdout.emit('data', Buffer.from(`${JSON.stringify({
    event: 'result',
    result: { status: 'SUCCESS', response: '', finished_reason: 'interrupted' },
  })}\n`))
  interrupted.finish(0)
  assert.equal((await interrupted.run.result).stopReason, 'aborted')

  const timedOut = harness()
  timedOut.stdout.emit('data', Buffer.from(`${JSON.stringify({
    event: 'result',
    result: { status: 'SUCCESS', response: '', finished_reason: 'print_timeout' },
  })}\n`))
  timedOut.finish(0)
  const result = await timedOut.run.result
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic, /category: timeout/)
})

test('denied actions in plan mode do not fail a successful read-only run', async () => {
  const h = harness({ mode: 'plan' })
  h.stdout.emit('data', Buffer.from(`${JSON.stringify({
    event: 'result',
    result: { status: 'SUCCESS', response: 'read only answer', denied_actions: [{ tool: 'write' }] },
  })}\n`))
  h.finish(0)
  const result = await h.run.result
  assert.equal(result.stopReason, 'completed')
})
