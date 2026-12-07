import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyExit, classifyStderr, diagnosticText } from '../lib/run.js'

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
