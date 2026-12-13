/**
 * One-shot Antigravity child lifecycle.
 *
 * Each delegation spawns a fresh `agy --print` process in the parent workspace,
 * reads its `--output-format stream-json` event stream, and settles exactly one
 * `SubagentResult`. Startup failures reject `start()` after provider-owned
 * cleanup; post-publication failures resolve through the result with a fixed,
 * safe diagnostic instead of rejecting the run.
 *
 * This module intentionally imports no DeepSeek Harness package: the subagent
 * seam contracts it implements are plain object shapes, which keeps the module
 * unit-testable outside a host and makes `npm run smoke` exercise the exact same
 * code the host runs. The process-handle contract consumed here is the
 * `ctx.subprocess.spawn` surface: `{ stdout, stderr, stdin, done, waitForExit,
 * terminate }`.
 *
 * @module dsh-subagent-antigravity/run
 */

import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

/** Upper bound for provider-authored diagnostic text (seam contract). */
const MAX_DIAGNOSTIC_BYTES = 4096
/** Per-line stdout cap; large terminal frames are legitimate, runaway lines are not. */
const MAX_LINE_BYTES = 16 * 1024 * 1024

/** Turn a thrown value into an Error. */
export function errorText(value) {
    if (value instanceof Error) return value.message
    return String(value)
}

/**
 * Assert the child directory can host the process.
 *
 * The seam supplies an absolute directory; a relative path would be re-anchored
 * to the host process, and a missing one would surface as an ambiguous spawn
 * ENOENT, so both are rejected before the process boundary.
 *
 * @param {string} prefix - diagnostic prefix.
 * @param {string} label - which source supplied the value.
 * @param {unknown} cwd - candidate directory.
 * @returns {string} the validated directory.
 */
export function assertUsableCwd(prefix, label, cwd) {
    if (typeof cwd !== 'string' || cwd === '') throw new Error(`${prefix}: ${label} is required`)
    if (!isAbsolute(cwd)) throw new Error(`${prefix}: ${label} must be an absolute path: ${cwd}`)
    let directory = false
    try {
        directory = statSync(cwd).isDirectory()
        if (directory) accessSync(cwd, constants.X_OK)
    } catch {
        directory = false
    }
    if (!directory) throw new Error(`${prefix}: ${label} is not an accessible directory: ${cwd}`)
    return cwd
}

/** Join the textual blocks of a harness prompt into the child's task text. */
export function promptText(prompt) {
    if (!Array.isArray(prompt)) return ''
    return prompt
        .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('\n\n')
        .trim()
}

/** Map an Antigravity terminal status to the harness stop-reason vocabulary. */
export function mapTerminalStatus(status) {
    switch (String(status).toUpperCase()) {
        case 'SUCCESS':
            return 'completed'
        case 'CANCELLED':
        case 'CANCELED':
            return 'aborted'
        case 'MAX_TOKENS':
        case 'MAX_TOKENS_EXCEEDED':
            return 'max-tokens'
        case 'REFUSAL':
        case 'REFUSED':
            return 'refusal'
        default:
            return 'error'
    }
}

const MAX_DETAIL_CHARS = 320
const ANSI = /\u001B\[[0-9;?]*[ -/]*[@-~]/g
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g
/** Redaction passes applied before any CLI text becomes model-visible. */
const REDACTIONS = [
    // `Authorization: Basic <payload>`, `"Authorization":"Basic …"`, Go map form
    [/\bAuthorization(?:\\?["'])?\s*[:=]\s*\[?["']?(?:Basic|Bearer|Digest|Token)?[\s"']*[^\s"',;\]}]+/gi, 'Authorization=<redacted>'],
    [/\b(?:Basic|Digest)\s+[A-Za-z0-9+/=]{6,}/gi, '<redacted>'],
    [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>'],
    // Google/OpenAI/GitHub/Slack/AWS token shapes, JWTs and OAuth refresh tokens
    [/\b(?:ya29|AIza|sk-)[A-Za-z0-9._-]{8,}/g, '<redacted>'],
    [/\b1\/\/[A-Za-z0-9._-]{10,}/g, '<redacted>'],
    [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g, '<redacted>'],
    [/\b(?:gh[pousr]_|xox[baprs]-)[A-Za-z0-9_-]{8,}/g, '<redacted>'],
    [/\bAKIA[0-9A-Z]{16}\b/g, '<redacted>'],
    // `key=…`, `"api_key": "…"`, `access_token: …` (quotes may be escaped)
    [/\\?["']?[A-Za-z0-9_-]*(?:key|token|secret|password|passwd|credential)[A-Za-z0-9_-]*(?:\\?["'])?\s*[:=]\s*\\?["']?[^\s"',;}]+\\?["']?/gi, '<redacted>'],
    // whole cookie headers, regardless of value length
    [/\\?["']?\b(?:Cookie|Set-Cookie)(?:\\?["'])?\s*:\s*\\?["']?(?:[^;\s"']+(?:;\s*)?)+/gi, '<redacted>'],
    // query codes / session ids with token-shaped values
    [/\b(?:code|cookie|set-cookie|jwt|session|authorization)\s*[:=]\s*[A-Za-z0-9._~+/=-]{12,}/gi, '<redacted>'],
    [/(\/\/)[^/\s:@]+(?::[^/\s@]+)?@/g, '$1<redacted>@'],
    [/\/(?:home|Users|root)\/[^\s"')]+/g, '<path>'],
    [/[A-Za-z]:\\Users\\[^\s"')]+/g, '<path>'],
]

/**
 * Collapse a CLI error string into one bounded, redacted detail line.
 *
 * The text crosses into a model-visible diagnostic, so credentials, proxy
 * passwords and user paths are removed and control/ANSI sequences are dropped
 * before the code-point-safe truncation.
 */
export function redactText(text, maxChars = MAX_DETAIL_CHARS) {
    if (typeof text !== 'string') return ''
    let value = text.replace(ANSI, ' ').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()
    if (value === '') return ''
    // JSON-escaped quotes defeat the key patterns; normalise them first.
    value = value.replace(/\\"/g, '"')
    // Two passes so a redaction that reveals another token shape is caught too.
    for (let pass = 0; pass < 2; pass += 1) {
        for (const [pattern, replacement] of REDACTIONS) value = value.replace(pattern, replacement)
    }
    const points = [...value]
    return points.length > maxChars ? `${points.slice(0, maxChars).join('')}…` : value
}

/** Collapse a CLI error string into one bounded, redacted detail line. */
export function failureDetail(error) {
    return redactText(error, MAX_DETAIL_CHARS)
}

/** Refine the category from the CLI's own error text, when it names one. */
export function classifyTerminalError(error) {
    const text = typeof error === 'string' ? error : ''
    if (/invalid model selection|not recognized as a known model|unknown model/i.test(text)) return 'model-selection'
    if (/quota (?:reached|exceeded)|resource[_ ]exhausted|rate limit|too many requests|\b429\b|weekly limit|five[ -]hour limit|exceeded your/i.test(text)) return 'quota'
    if (/not logged|logged out|invalid_grant|unauthorized|token expired|sign[\s-]?in/i.test(text)) return 'auth'
    if (/proxy|dial tcp|connection refused|connection reset|TLS handshake|no such host|unexpected EOF/i.test(text)) return 'network'
    return ''
}

/** Compose a diagnostic whose hint stays inside the byte cap. */
function composeDiagnostic(stage, category, extra = '', context = {}) {
    const hint = categoryHint(category, context)
    return diagnosticText(stage, category, [extra, hint].filter(part => part !== '').join('; '))
}

/** Category for a non-success terminal status, using only closed facts. */
function terminalCategory(status) {
    const normalized = String(status).toUpperCase()
    if (normalized === 'CANCELLED' || normalized === 'CANCELED') return 'aborted'
    if (normalized.includes('TIMEOUT')) return 'timeout'
    if (normalized.includes('QUOTA') || normalized.includes('RATE') || normalized.includes('LIMIT')) return 'quota'
    return 'product-error'
}

/** Build one fixed, safe diagnostic line. */
export function diagnosticText(stage, category, extra = '') {
    const base = `Subagent failure (provider: Antigravity; stage: ${stage}; category: ${category}${extra === '' ? '' : `; ${extra}`})`
    const bytes = Buffer.byteLength(base, 'utf8')
    if (bytes <= MAX_DIAGNOSTIC_BYTES) return base
    // slice by UTF-8 bytes, then drop a partial trailing code point
    return Buffer.from(base, 'utf8').subarray(0, MAX_DIAGNOSTIC_BYTES).toString('utf8').replace(/\uFFFD+$/, '')
}

/**
 * Classify the child's stderr into a fixed category without retaining its text.
 *
 * Stderr is an observation channel only: it is never copied into the model-
 * visible diagnostic, but a signed-out or rate-limited CLI is recognized so the
 * operator gets the right hint instead of a generic failure.
 */
export function classifyStderr(text) {
    // Help text embedded in a usage error mentions "login"/"sign in"; it is not a
    // credential failure.
    const value = String(text ?? '').replace(/Usage of [^:]+:[\s\S]*$/i, ' ')
    const text2 = value
    if (/SLOT_BUSY|槽位\s*\S+\s*忙|并发已满/.test(text2)) return 'slot-busy'
    if (/sign[\s-]?in|not signed in|not logged|logged out|login|authenticat|credential|invalid_grant|unauthorized|token expired/i.test(text2)) return 'auth'
    if (/proxy|dial tcp|connection refused|connection reset|TLS handshake|no such host|unexpected EOF/i.test(text2)) return 'network'
    if (/quota|rate limit|resource[_ ]exhausted|weekly limit|five[ -]hour limit|exceeded your/i.test(text2)) return 'quota'
    if (/(?:status|http|code)[^\n]{0,12}429\b|\b429\s+(?:Too Many|RESOURCE)/i.test(text2)) return 'quota'
    if (/permission|denied|approval/i.test(text2)) return 'permission'
    return 'unknown'
}

/**
 * Classify a completed child by exit code first, then stderr.
 *
 * The slot launcher exits 75 (EX_TEMPFAIL) when another delegation holds the
 * account slot, so that "busy" never has to be inferred from English text.
 *
 * @param {unknown} code - the child's exit code, when known.
 * @param {string} text - captured stderr, used only for classification.
 * @returns {'slot-busy' | 'auth' | 'quota' | 'permission' | 'unknown'} category.
 */
export function classifyExit(code, text) {
    if (code === 75) return 'slot-busy'
    return classifyStderr(text)
}

/**
 * Read the exit code out of a subprocess outcome.
 *
 * The seam's `done` resolves `{ exitCode, signal }`; older forks of this module
 * read `outcome.code`, which never matched and silently dropped every exit code
 * from the diagnostic. Both names are accepted.
 *
 * @param {unknown} outcome - resolved `done` value.
 * @returns {number | undefined} the exit code when the outcome carries one.
 */
export function exitCodeOf(outcome) {
    if (outcome === null || typeof outcome !== 'object') return undefined
    if (Number.isInteger(outcome.exitCode)) return outcome.exitCode
    if (Number.isInteger(outcome.code)) return outcome.code
    return undefined
}

/** Map a stderr category to the next step the operator should take. */
function categoryHint(category, context = {}) {
    switch (category) {
        case 'auth':
            return context.slot === undefined
                ? 'the Antigravity CLI is not signed in; run "agy login" and complete the Google sign-in'
                : `the Antigravity account for slot ${context.slot} is not signed in; run "agy-acc ${context.slot} login" and complete the Google sign-in`
        case 'quota':
            return 'the signed-in Antigravity account has no quota for this model right now; check "agy usage" (or "agy-acc <slot> usage") and try another model or slot'
        case 'permission':
            return context.mode === 'plan'
                ? 'plan mode is read-only and never receives --dangerously-skip-permissions; use mode accept-edits or auto when the child must change files'
                : 'headless mode cannot prompt for permissions; keep skipPermissions enabled or add permission allow rules'
        case 'slot-busy':
            return 'the account slot is busy with another delegation; wait for it, use another slot, or ask the operator to raise AGY_SLOT_LOCK_PER_SLOT in the plugin config'
        case 'network':
            return 'the CLI could not reach Google through its relay/proxy; check the slot egress with "agy-acc <slot> --check", its NO_PROXY list, and the relay process'
        case 'model-selection':
            return 'the account does not offer that model id or effort; query list_antigravity_models for that account and retry with a listed combination'
        default:
            return ''
    }
}

/**
 * Wire one `agy --print` process into a seam `SubagentRun`.
 *
 * @param {{cwd?: string, prompt: unknown, signal: AbortSignal}} request - the seam start request.
 * @param {{
 *   command: string,
 *   args: string[],
 *   cwd: string,
 *   env: Record<string, string>,
 *   graceMs: number,
 *   timeoutMs: number,
 *   spawn: (spec: {
 *     argv: string[], cwd: string,
 *     stdio: {stdin: 'ignore', stdout: 'pipe', stderr: 'pipe'},
 *     graceMs: number, env: Record<string, string>,
 *   }) => {
 *     stdin?: { end?: () => void } | undefined,
 *     stdout: { on: Function, off?: Function } | undefined,
 *     stderr?: { on: Function, off?: Function } | undefined,
 *     done: Promise<unknown>,
 *     waitForExit: (signal?: AbortSignal) => Promise<boolean>,
 *     terminate: () => void,
 *   },
 *   onError?: (error: Error, stopReason: string) => void,
 * }} spec - resolved spawn specification.
 * @returns {{id: string, result: Promise<object>, dispose: () => Promise<void>}} the run handle.
 */
export function startAntigravityRun(request, spec) {
    if (request.signal.aborted) {
        throw new Error('subagent-antigravity: request was aborted before the child started')
    }
    const cwd = assertUsableCwd('subagent-antigravity', 'child cwd', request.cwd === undefined || request.cwd === '' ? spec.cwd : request.cwd)
    const prompt = promptText(request.prompt)
    if (prompt === '') {
        throw new Error('subagent-antigravity: the delegation prompt has no text content')
    }

    let child
    try {
        child = spec.spawn({
            argv: [spec.command, ...spec.args],
            cwd,
            stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
            graceMs: spec.graceMs,
            env: spec.env,
        })
    } catch (error) {
        try {
            spec.onError?.(new Error(errorText(error)), 'error')
        } catch {
            /* the diagnostic sink cannot replace the startup failure */
        }
        throw new Error(diagnosticText('process', 'spawn'))
    }
    if (child.stdout === undefined) {
        try {
            child.terminate()
        } catch {
            /* nothing to terminate */
        }
        throw new Error('subagent-antigravity: the subprocess implementation dropped the piped stdout stream')
    }

    // Handle contract: stdin/stdout/stderr are Node streams, `done` settles at
    // process close, `terminate()` owns the SIGTERM→SIGKILL ladder and
    // `waitForExit()` is the bounded observation of that ladder.

    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    let buffer = ''
    const assistantText = []
    let terminalEvent
    let resolved = false
    let cancelled = false
    let timedOut = false
    let processExited = false
    let processOutcome
    let stderrText = ''

    let resolveTerminal
    const terminal = new Promise(resolve => {
        resolveTerminal = resolve
    })
    let timeoutTimer
    let onAbort
    /** Resolve the terminal race exactly once and release its timers/listeners. */
    const settle = value => {
        if (resolved) return
        resolved = true
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        if (onAbort !== undefined) request.signal.removeEventListener('abort', onAbort)
        resolveTerminal(value)
    }

    /** Parse one complete NDJSON line. */
    const consumeLine = line => {
        if (line === '') return
        // Drop an oversized line whole before parsing: a cut JSON line must never
        // be mistaken for the terminal frame.
        if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) return
        let event
        try {
            event = JSON.parse(line)
        } catch {
            return
        }
        if (event === null || typeof event !== 'object') return
        if (event.event === 'result' && event.result !== null && typeof event.result === 'object') {
            terminalEvent = event.result
            settle({ kind: 'terminal' })
        } else if (event.event === 'step_update' && event.step_update !== null && typeof event.step_update === 'object') {
            const update = event.step_update
            if (update.step_type === 'agent_response' && typeof update.text_delta === 'string' && update.text_delta !== '') {
                assistantText.push(update.text_delta)
            }
        }
    }

    /** Set once a single line exceeds the cap: drop the rest of that line, not the next one. */
    let skippingLine = false
    /** Consume one stdout chunk, keeping only complete NDJSON lines. */
    const onStdout = chunk => {
        buffer += outDecoder.write(chunk)
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index).trim()
            buffer = buffer.slice(index + 1)
            if (skippingLine) {
                skippingLine = false
                continue
            }
            consumeLine(line)
        }
        if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
            buffer = ''
            skippingLine = true
        }
    }
    /** Capture stderr for classification only; its text never leaves the host. */
    const onStderr = chunk => {
        stderrText = (stderrText + errDecoder.write(chunk)).slice(-8192)
    }
    child.stdout.on('data', onStdout)
    child.stderr?.on?.('data', onStderr)

    /** Flush a final unterminated stdout line when the child closes its pipe. */
    const flushStdout = () => {
        const line = buffer.trim()
        buffer = ''
        if (skippingLine) {
            skippingLine = false
            return
        }
        consumeLine(line)
    }

    const done = Promise.resolve(child.done).then(
        outcome => {
            processOutcome = outcome
            return outcome
        },
        error => {
            processOutcome = { error: errorText(error) }
            try {
                spec.onError?.(new Error(errorText(error)), 'spawn')
            } catch {
                /* the diagnostic sink cannot replace the failure */
            }
            return processOutcome
        },
    )
    void done.then(() => {
        processExited = true
        flushStdout()
        settle({ kind: 'process-exit' })
    })

    if (spec.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
            timedOut = true
            cancelChild()
            settle({ kind: 'timeout' })
        }, spec.timeoutMs)
    }
    onAbort = () => {
        cancelled = true
        cancelChild()
        settle({ kind: 'cancelled' })
    }
    request.signal.addEventListener('abort', onAbort, { once: true })

    /** Stop the child through the seam's termination ladder. */
    function cancelChild() {
        try {
            child.terminate()
        } catch {
            /* termination races with a naturally exited process */
        }
    }

    /** Snapshot the child's assistant text as harness content blocks. */
    const collectOutput = () => {
        const text = assistantText.join('').trim()
        return text === '' ? [] : [{ type: 'text', text }]
    }

    /** Build the terminal result from the settled race. */
    const buildResult = race => {
        if (race.kind === 'cancelled' || cancelled) {
            return { output: collectOutput(), stopReason: 'aborted' }
        }
        if (race.kind === 'timeout' || timedOut) {
            return {
                output: collectOutput(),
                diagnostic: composeDiagnostic(
                    'run',
                    'timeout',
                    'the delegation exceeded timeoutMs (raise timeoutMs for long build/test tasks)',
                ),
                stopReason: 'error',
            }
        }
        if (race.kind === 'process-exit') {
            // The result frame may have raced the process close; prefer it.
            if (terminalEvent === undefined) {
                const exitCode = processExited ? exitCodeOf(processOutcome) : undefined
                const signal = processOutcome !== null && typeof processOutcome === 'object'
                    && typeof processOutcome.signal === 'string' ? processOutcome.signal : undefined
                const category = processExited ? classifyExit(exitCode, stderrText) : 'unknown'
                const extra = exitCode !== undefined
                    ? `exitCode: ${exitCode}`
                    : (signal === undefined ? '' : `signal: ${signal}`)
                const diagnostic = composeDiagnostic(
                    'process',
                    category === 'unknown' ? 'process-exit' : category,
                    [spec.slotLabel === undefined ? '' : `slot: ${spec.slotLabel}`, extra].filter(part => part !== '').join('; '),
                    { slot: spec.slotLabel, mode: spec.mode },
                )
                return { output: collectOutput(), diagnostic, stopReason: 'error' }
            }
        }
        const terminalResult = terminalEvent ?? {}
        const finished = String(terminalResult.finished_reason ?? '').toLowerCase()
        if (finished === 'interrupted') {
            return { output: collectOutput(), stopReason: 'aborted' }
        }
        if (finished === 'print_timeout' || finished === 'timeout') {
            return {
                output: collectOutput(),
                diagnostic: composeDiagnostic('run', 'timeout', 'the CLI reported print_timeout'),
                stopReason: 'error',
            }
        }
        const status = mapTerminalStatus(terminalResult.status)
        const response = typeof terminalResult.response === 'string' ? terminalResult.response.trim() : ''
        const output = response === '' ? collectOutput() : [{ type: 'text', text: response }]
        const denied = Array.isArray(terminalResult.denied_actions) ? terminalResult.denied_actions.length : 0
        // A run whose tools were auto-denied is an error even when the terminal
        // status says SUCCESS: headless mode cannot prompt, so the child may
        // have answered from partial evidence without doing the requested work.
        if (denied > 0 && status === 'completed' && spec.mode !== 'plan') {
            const diagnostic = composeDiagnostic(
                'run',
                'permission',
                [spec.slotLabel === undefined ? '' : `slot: ${spec.slotLabel}`, `deniedActions: ${denied}`].filter(part => part !== '').join('; '),
                { slot: spec.slotLabel, mode: spec.mode },
            )
            return { output, diagnostic, stopReason: 'error' }
        }
        if (status === 'completed') {
            if (output.length === 0) {
                return { output, diagnostic: diagnosticText('run', 'invalid-result'), stopReason: 'error' }
            }
            return { output, stopReason: 'completed' }
        }
        if (status === 'aborted') {
            return { output, stopReason: 'aborted' }
        }
        // The CLI's own error text is the only actionable fact here: keep it,
        // bounded, instead of reporting a bare category.
        const detail = failureDetail(terminalResult.error)
        const category = classifyTerminalError(terminalResult.error) || terminalCategory(terminalResult.status)
        const extra = [spec.slotLabel === undefined ? '' : `slot: ${spec.slotLabel}`, detail === '' ? '' : `detail: ${detail}`]
            .filter(part => part !== '')
            .join('; ')
        const diagnostic = composeDiagnostic('run', category, extra, { slot: spec.slotLabel, mode: spec.mode })
        return { output, diagnostic, stopReason: status }
    }

    const result = terminal.then(
        race => buildResult(race),
        () => {
            try {
                spec.onError?.(new Error('terminal race failed'), 'error')
            } catch {
                /* contained */
            }
            return { output: collectOutput(), diagnostic: diagnosticText('run', 'unknown'), stopReason: 'error' }
        },
    )

    let disposal
    /** Idempotent teardown: cancel, wait for the managed range, release streams. */
    const dispose = () => {
        if (disposal !== undefined) return disposal
        disposal = (async () => {
            if (!resolved) {
                cancelled = true
                settle({ kind: 'cancelled' })
            }
            try {
                child.stdout?.off?.('data', onStdout)
                child.stderr?.off?.('data', onStderr)
            } catch {
                /* streams may already be destroyed */
            }
            const grace = Math.ceil(spec.graceMs + 2000)
            if (!processExited) {
                try {
                    child.terminate()
                } catch {
                    /* already exited */
                }
                try {
                    await child.waitForExit(AbortSignal.timeout(grace))
                } catch {
                    /* termination ladder failures do not replace a captured result */
                }
            }
            // `waitForExit` can time out without the handle settling; bound the wait.
            await Promise.race([
                done.catch(() => undefined),
                new Promise(resolve => setTimeout(resolve, grace)),
            ])
        })()
        return disposal
    }

    return { id: randomUUID(), result, dispose }
}
