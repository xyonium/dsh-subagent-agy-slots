import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyExit, classifyStderr, classifyTerminalError, diagnosticText, exitCodeOf, failureDetail } from '../lib/run.js'
import { resolveAgyCommand } from '../lib/resolve.js'

test('exit 75 is reported as a busy slot, not a generic process exit', () => {
  assert.equal(classifyExit(75, 'anything'), 'slot-busy')
})

test('stderr classification still wins for non-75 exits', () => {
  assert.equal(classifyExit(1, 'Please sign in to continue'), 'auth')
  assert.equal(classifyExit(1, '429 RESOURCE_EXHAUSTED'), 'quota')
  assert.equal(classifyExit(1, 'permission denied'), 'permission')
  assert.equal(classifyExit(1, 'boom'), 'unknown')
  assert.equal(classifyStderr(''), 'unknown')
})

test('diagnostics stay fixed text: no stderr is copied into them', () => {
  const line = diagnosticText('process', 'slot-busy', 'exitCode: 75')
  assert.match(line, /^Subagent failure \(provider: Antigravity; stage: process; category: slot-busy; exitCode: 75\)$/)
  assert.equal(line.includes('token'), false)
})

test('exitCodeOf reads the seam field exitCode (and tolerates code)', () => {
  assert.equal(exitCodeOf({ exitCode: 75, signal: null }), 75)
  assert.equal(exitCodeOf({ exitCode: null, signal: 'SIGTERM' }), undefined)
  assert.equal(exitCodeOf({ code: 3 }), 3)
  assert.equal(exitCodeOf(undefined), undefined)
  assert.equal(exitCodeOf('boom'), undefined)
})

test('launcher busy text is classified even without an exit code', () => {
  assert.equal(classifyStderr('SLOT_BUSY: slot 2 is full'), 'slot-busy')
  assert.equal(classifyStderr('✘ 槽位 2 忙（8 并发已满）'), 'slot-busy')
})

test('a model-selection error is classified and its text is kept', () => {
  const error = 'invalid model selection (--model "gemini-4-neon"): model gemini-4-neon is not recognized as a known model in settings\nAvailable models:\n  Gemini 4 Hydrogen (High)'
  assert.equal(classifyTerminalError(error), 'model-selection')
  assert.equal(classifyTerminalError('boom'), '')
  assert.equal(
    classifyTerminalError('Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits.'),
    'quota',
  )
  assert.equal(classifyTerminalError('429 Too Many Requests'), 'quota')
  const detail = failureDetail(error)
  assert.match(detail, /^invalid model selection/)
  assert.equal(detail.includes('\n'), false)
  assert.ok(detail.length <= 321, `detail grew to ${detail.length}`)
  assert.equal(failureDetail(undefined), '')
})

test('failureDetail redacts credentials and paths and keeps code points intact', () => {
  const raw = '\u001b[31mBearer ya29.abc123DEF\u001b[0m fetch http://user:pw@proxy.example/x '
    + '{"api_key":"my_super_secret_123"} {"access_token": "tok_secret_value_999"} '
    + 'Header Authorization: Basic dXNlcjpzZWNyZXRwYXNz failed '
    + 'key=AIzaSyDUMMYVALUE failed at /home/eli/.config/antigravity/plugin-secrets.json '
    + 'ctrl\u0007char ' + 'a'.repeat(319) + '🚀'
  const detail = failureDetail(raw)
  assert.equal(detail.includes('ya29'), false)
  assert.equal(detail.includes('user:pw'), false)
  assert.equal(detail.includes('AIzaSyDUMMYVALUE'), false)
  assert.equal(detail.includes('my_super_secret_123'), false)
  assert.equal(detail.includes('tok_secret_value_999'), false)
  assert.equal(detail.includes('dXNlcjpzZWNyZXRwYXNz'), false)
  assert.equal(detail.includes('/home/eli'), false)
  assert.equal(detail.includes('\u0007'), false)
  assert.equal(detail.includes('\u001b'), false)
  assert.ok(detail.length <= 321, `detail grew to ${detail.length}`)
  assert.ok(detail.isWellFormed(), 'truncation must not split a surrogate pair')
})

test('a missing default launcher carries the install instructions', () => {
  const result = resolveAgyCommand({ command: 'agy', env: { PATH: '/nonexistent' }, home: '/tmp/nohome', probe: () => false })
  assert.equal(result.ok, false)
  assert.match(result.error, /Install it with/)
})

test('a custom missing launcher stays specific', () => {
  const result = resolveAgyCommand({ command: 'my-agy', env: { PATH: '/nonexistent' }, home: '/tmp/nohome', probe: () => false })
  assert.equal(result.ok, false)
  assert.match(result.error, /configured command "my-agy" was not found/)
  assert.equal(result.error.includes('Install it with'), false)
})

test('escaped-JSON and quoted-cookie credentials are redacted too', () => {
  const cases = [
    '\\"api_key\\":\\"supersecret123\\"',
    '\\"Authorization\\":\\"raw_secret_val\\"',
    '{"Cookie": "session=abc123; sid=xyz987"}',
  ]
  for (const value of cases) {
    const detail = failureDetail(value)
    for (const secret of ['supersecret123', 'raw_secret_val', 'abc123', 'xyz987']) {
      assert.equal(detail.includes(secret), false, `${value} leaked ${secret}: ${detail}`)
    }
  }
})

test('a usage error is not reported as a permission failure', () => {
  const usage = 'flags provided but not defined: -bogus\nUsage of agy:\n  --dangerously-skip-permissions  Auto-approve all tool permission requests'
  assert.equal(classifyStderr(usage), 'unknown')
})
