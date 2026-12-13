/**
 * Live model discovery for one Antigravity account slot.
 *
 * The subagent seam (`ctx.subagents`) carries no model catalog: a provider
 * advertises only four capability booleans, so a calling model cannot see which
 * models an account can actually run. DeepSeek Harness solves the same problem
 * for its own subagent tool with a dedicated discovery tool
 * (`list_subagent_models`), and this module supplies the Antigravity equivalent:
 * it runs `agy models` inside one slot's environment, parses the listing, folds
 * effort-suffixed ids back into one row per base model, and caches the result so
 * repeated calls do not pay the network round trip.
 *
 * @module dsh-subagent-agy-slots/models
 */

import { StringDecoder } from 'node:string_decoder'

import { EFFORTS } from './config.js'
import { errorText, exitCodeOf, redactText } from './run.js'

/** Keep a runaway listing bounded instead of buffering forever. */
const MAX_STDOUT_BYTES = 256 * 1024
/** `agy` prints the real failure early, then buries it in file-watcher spam. */
const MAX_STDERR_HEAD_BYTES = 4 * 1024
const MAX_STDERR_TAIL_BYTES = 1024

/** `agy models` needs a network round trip; measured ~2-9 s on a warm account. */
export const DEFAULT_MODELS_TIMEOUT_MS = 60_000

/** A model catalog is stable enough that 10 minutes saves most repeat calls. */
export const DEFAULT_MODELS_TTL_MS = 10 * 60 * 1000

/** Cancellation reason that keeps `name === 'AbortError'` for host classifiers. */
export function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Parse `agy models` output into `{id, name}` rows.
 *
 * The real format is `<id>\t<display name>`; older builds may print bare ids.
 * Log lines (`Fetching available models...`) and stderr noise never match, so
 * they are dropped instead of being mistaken for a model id.
 *
 * @param text - captured stdout of `agy models`.
 * @returns model rows in CLI order, deduplicated by id.
 */
export function parseModels(text) {
  const rows = []
  const seen = new Set()
  const lines = String(text ?? '').split(/\r?\n/)
  for (const line of lines) {
    const value = line.trim()
    if (value === '') continue
    if (/^Fetching\b/i.test(value) || /^(ERROR|WARNING):/i.test(value)) continue
    const tab = value.indexOf('\t')
    let id
    let name
    if (tab === -1) {
      // Fallback for id-only builds: a bare token, never a sentence or log line.
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) continue
      id = value
      name = value
    } else {
      id = value.slice(0, tab).trim()
      // A log line or a future table header (`ID\tNAME`) is not a model id.
      if (id === '' || /\s/.test(id)) continue
      if (id === id.toUpperCase() && /[A-Z]/.test(id)) continue
      name = value.slice(tab + 1).trim() || id
    }
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    rows.push({ id, name })
  }
  return rows
}

/**
 * Fold `Model (Effort)` rows into one entry per base model.
 *
 * `agy models` lists concrete ids such as `gemini-4-hydrogen-xhigh`; callers of
 * the `antigravity` tool think in terms of a base model plus an effort. Only a
 * display suffix that is a real effort *and* an id suffix is folded, so family
 * variants (`Orchestrator (Carbon)`) stay as their own rows.
 *
 * @param rows - parsed model rows.
 * @returns grouped base models plus standalone ids, each in stable order.
 */
export function groupModels(rows) {
  const groups = new Map()
  const singles = []
  for (const row of rows) {
    const match = /^(.*\S)\s+\(([^()]+)\)$/.exec(row.name)
    const label = match === null ? undefined : match[2].trim().toLowerCase()
    const effort = label !== undefined && EFFORTS.includes(label) ? label : undefined
    const suffix = `-${effort ?? ''}`
    const base = effort === undefined || !row.id.toLowerCase().endsWith(suffix)
      ? undefined
      : row.id.slice(0, row.id.length - suffix.length)
    if (effort === undefined || base === undefined || base === '') {
      singles.push({ id: row.id, name: row.name })
      continue
    }
    const group = groups.get(base) ?? { base, name: match[1].trim(), models: [] }
    group.models.push({ id: row.id, effort })
    groups.set(base, group)
  }
  const ordered = [...groups.values()].sort((left, right) => left.base.localeCompare(right.base))
  for (const group of ordered) {
    group.models.sort((left, right) => EFFORTS.indexOf(left.effort) - EFFORTS.indexOf(right.effort))
  }
  singles.sort((left, right) => left.id.localeCompare(right.id))
  return { groups: ordered, singles }
}

/** Pick the most diagnostic stderr line (auth/quota beats watcher noise). */
function stderrHint(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
  const useful = [...lines].reverse()
    .find(line => /not logged|log ?in|sign in|logged out|authenticat|invalid_grant|unauthorized|permission denied|quota|rate limit|RESOURCE_EXHAUSTED|SLOT_BUSY|槽位|并发已满|busy/i.test(line)
      && !/^Fetching available models/i.test(line))
  const line = useful ?? lines.at(-1)
  return line === undefined ? '' : redactText(line, 240)
}

/** Render a cache age such as `8s ago` or `3m ago`. */
function ageText(ageMs) {
  const seconds = Math.max(0, Math.round(ageMs / 1000))
  return seconds < 90 ? `${seconds}s ago` : `${Math.round(seconds / 60)}m ago`
}

/**
 * Render one slot's catalog as model-facing text.
 *
 * @param slot - slot id the listing belongs to.
 * @param rows - parsed model rows (empty when the account advertised none).
 * @param meta - `{ageMs, cached, stderr, exitCode, signal, command}` describing the probe.
 * @returns text for the tool result.
 */
export function formatCatalog(slot, rows, meta = {}) {
  const source = meta.cached === true ? `cached, ${ageText(meta.ageMs ?? 0)}` : 'live'
  // Single-account profiles have no slot name; never invent one the caller could pass.
  const scope = typeof meta.scope === 'string' && meta.scope !== '' ? meta.scope : `slot ${slot}`
  if (rows.length === 0) {
    const command = String(meta.command ?? 'agy').split('/').pop()
    if (meta.exitCode === 75) {
      return `${scope}: the account slot is busy with another agy process (\`${command} models\` exited 75). `
        + 'Retry after it finishes, use another slot, or raise AGY_SLOT_LOCK_PER_SLOT.'
    }
    if (typeof meta.signal === 'string' && meta.signal !== '') {
      const detail = stderrHint(meta.stderr)
      return `${scope}: \`${command} models\` was terminated by ${meta.signal} (${source}).`
        + (detail === '' ? '' : `\nDiagnostic: ${detail}`)
    }
    const cause = meta.exitCode !== undefined && meta.exitCode !== 0
      ? `exited ${meta.exitCode}`
      : ''
    const hint = cause === '' ? '' : `; \`${command} models\` ${cause}`
    const launcher = String(meta.command ?? '').split(/[\\/]/).pop()
    const single = meta.scope === 'account'
    const login = !single && launcher !== undefined && launcher.includes('agy-acc')
      ? `\`agy-acc ${slot} --check\``
      : '`agy login`'
    const detail = stderrHint(meta.stderr)
    const stderr = detail === '' ? '' : `\nDiagnostic: ${detail}`
    return `${scope}: no models returned (${source})${hint}. The account may not be logged in — check it with ${login}.${stderr}`
  }
  const { groups, singles } = groupModels(rows)
  const lines = [`${scope} — ${rows.length} models (${source}${meta.truncated === true ? ', truncated' : ''})`]
  if (meta.truncated === true) {
    lines.push('The listing was cut at the capture limit: treat this as an incomplete catalog and re-query before relying on it.')
  }
  for (const group of groups) {
    const efforts = group.models.map(model => model.effort).join(' | ')
    lines.push(`${group.base} — ${group.name} — effort: ${efforts}`)
  }
  for (const single of singles) lines.push(`${single.id} — ${single.name}`)
  const example = groups[0]
  const exampleEffort = example?.models.at(-1)?.effort
  lines.push(
    '',
    example === undefined || exampleEffort === undefined
      ? 'Pass one of these ids as `model`; `effort` stays optional.'
      : 'Pass a base id as `model` with an optional `effort`, or the suffixed id alone (both work): '
        + `antigravity({ model: "${example.base}", effort: "${exampleEffort}" }) / antigravity({ model: "${example.base}-${exampleEffort}" }).`,
  )
  return lines.join('\n')
}

/**
 * Run one `agy models` probe and collect its stdout/stderr.
 *
 * A listing is only reported as data when the CLI exited 0: a signalled or
 * non-zero exit may have flushed a partial list, and presenting that as a real
 * catalog would silently hide models from the caller.
 *
 * @param spec - spawn function, argv, directory, environment, deadline, abort signal.
 * @returns `{entries, stderr, exitCode, signal, truncated, command}`; rejects on spawn failure, timeout, or abort.
 */
function probeModels(spec) {
  const { spawn, command, args, cwd, env, graceMs, timeoutMs, signal } = spec
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortError(signal))
      return
    }
    let child
    try {
      child = spawn({
        argv: [command, ...args],
        cwd,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs,
        env,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      reject(new Error(`could not start \`${String(command).split('/').pop()} ${args.join(' ')}\`: ${redactText(errorText(error), 200)}`))
      return
    }
    if (child?.stdout == null) {
      try {
        child?.terminate?.()
      } catch {
        /* nothing to terminate */
      }
      child?.done?.catch?.(() => {})
      reject(new Error(`\`${String(command).split('/').pop()} ${args.join(' ')}\` produced no stdout stream`))
      return
    }

    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    let stdout = ''
    let stderrHead = ''
    let stderrTail = ''
    let timedOut = false
    let aborted = false
    let stdoutTruncated = false

    const onStdout = chunk => {
      if (stdoutTruncated) return
      stdout += outDecoder.write(chunk)
      if (stdout.length >= MAX_STDOUT_BYTES) {
        stdout = stdout.slice(0, MAX_STDOUT_BYTES)
        stdoutTruncated = true
      }
    }
    const onStderr = chunk => {
      const text = errDecoder.write(chunk)
      if (stderrHead.length < MAX_STDERR_HEAD_BYTES) {
        stderrHead = (stderrHead + text).slice(0, MAX_STDERR_HEAD_BYTES)
      }
      stderrTail = (stderrTail + text).slice(-MAX_STDERR_TAIL_BYTES)
    }
    const terminateChild = () => {
      try {
        child.terminate?.()
      } catch {
        /* the ladder is best-effort here */
      }
    }
    // A caller-driven abort settles immediately; `child.done` may never come
    // (hung provider, throwing terminate), and a teardown must not hang on it.
    const onAbort = () => {
      aborted = true
      terminateChild()
      finish(abortError(signal))
    }
    child.stdout.on('data', onStdout)
    child.stderr?.on?.('data', onStderr)
    // A pipe error must not become an unhandled stream event on the host.
    child.stdout.on?.('error', () => {})
    child.stderr?.on?.('error', () => {})
    signal?.addEventListener?.('abort', onAbort, { once: true })

    let settled = false
    let backstop
    const timer = setTimeout(() => {
      // A deadline is not a cancellation: terminate, but keep the timeout
      // classification so the caller sees "did not answer", not AbortError.
      timedOut = true
      terminateChild()
      // A provider that never settles `done` after termination must not hang
      // the tool: wait out its SIGKILL ladder (grace + margin), then answer.
      backstop = setTimeout(() => {
        finish(new Error(`\`${String(command).split('/').pop()} ${args.join(' ')}\` did not exit after being terminated`))
      }, Math.max(100, graceMs + 2000))
      if (typeof backstop.unref === 'function') backstop.unref()
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    /** Settle once, flushing any partial multi-byte tail. */
    const finish = (error, outcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (backstop !== undefined) clearTimeout(backstop)
      signal?.removeEventListener?.('abort', onAbort)
      child.stdout?.off?.('data', onStdout)
      child.stderr?.off?.('data', onStderr)
      stdout += outDecoder.end()
      const tailText = errDecoder.end()
      stderrHead = (stderrHead + tailText).slice(0, MAX_STDERR_HEAD_BYTES)
      stderrTail = (stderrTail + tailText).slice(-MAX_STDERR_TAIL_BYTES)
      if (stdoutTruncated) {
        // Drop the partial final line so a cut id never looks like a model.
        const lastBreak = stdout.lastIndexOf('\n')
        stdout = lastBreak === -1 ? '' : stdout.slice(0, lastBreak + 1)
      }
      if (error !== undefined) {
        reject(error)
        return
      }
      const exitCode = exitCodeOf(outcome)
      const termSignal = typeof outcome?.signal === 'string' && outcome.signal !== ''
        ? outcome.signal
        : undefined
      const clean = exitCode === 0 && termSignal === undefined
      resolve({
        // A failed exit may have flushed a partial list; never present it as real.
        entries: clean ? parseModels(stdout) : [],
        // Keep the early lines that name the real failure plus the newest line:
        // the middle of the stream is dominated by file-watcher noise.
        stderr: stderrTail === '' || stderrHead.includes(stderrTail) ? stderrHead : `${stderrHead}\n${stderrTail}`,
        exitCode,
        signal: termSignal,
        truncated: stdoutTruncated,
        command,
      })
    }

    Promise.resolve(child.done).then(
      outcome => {
        if (timedOut) {
          finish(new Error(`\`${String(command).split('/').pop()} ${args.join(' ')}\` did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))}s`))
          return
        }
        if (aborted || signal?.aborted === true) {
          finish(abortError(signal))
          return
        }
        finish(undefined, outcome)
      },
      error => {
        if (timedOut) {
          finish(new Error(`\`${String(command).split('/').pop()} ${args.join(' ')}\` did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))}s`))
          return
        }
        if (aborted || signal?.aborted === true) {
          finish(abortError(signal))
          return
        }
        finish(new Error(`\`${String(command).split('/').pop()} ${args.join(' ')}\` failed: ${redactText(errorText(error), 200)}`))
      },
    )
  })
}

/**
 * Await one shared promise but let a caller's own signal abandon only its wait.
 *
 * @param promise - the shared probe.
 * @param signal - caller cancellation, or undefined.
 * @param onAbandon - called once when this caller stops waiting (before settling).
 * @returns the promise's value, or a rejection with the caller's abort reason.
 */
function abortable(promise, signal, onAbandon = () => {}) {
  if (signal == null) return promise
  if (signal.aborted) {
    // The caller left before we attached a handler; keep the shared probe's
    // eventual rejection from becoming an unhandled rejection on the host.
    promise.catch(() => {})
    onAbandon()
    return Promise.reject(abortError(signal))
  }
  return new Promise((resolve, reject) => {
    let done = false
    const onAbort = () => {
      if (done) return
      done = true
      onAbandon()
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Build a per-slot cached reader around `agy models`.
 *
 * One probe per slot is shared by concurrent callers. A caller's own `signal`
 * only abandons that caller's wait: the probe keeps running while someone else
 * is still waiting, and stops as soon as the last waiter leaves so a cancelled
 * discovery cannot hold the slot's `agy-acc` lock for the whole timeout.
 *
 * @param spec - `{spawn, command, cwd, graceMs, timeoutMs, ttlMs, now}`.
 * @returns `{read, peek, clear}` where `read` resolves one slot's catalog.
 */
export function createCatalog(spec) {
  const cache = new Map()
  const inflight = new Map()
  const now = typeof spec.now === 'function' ? spec.now : Date.now
  let generation = 0
  const ttl = Number.isFinite(spec.ttlMs) && spec.ttlMs > 0 ? spec.ttlMs : 0

  /** Whether a cache row is still usable (a disabled or non-monotonic clock never is). */
  function fresh(hit) {
    if (hit === undefined || ttl === 0) return false
    const age = now() - hit.at
    return age >= 0 && age < ttl
  }

  /** Start the one probe for a slot and register it as the in-flight entry. */
  function start(key, env) {
    const controller = new AbortController()
    const entry = { key, controller, waiters: 0, settled: false, startedAt: generation, promise: undefined }
    entry.promise = probeModels({
      spawn: spec.spawn,
      command: spec.command,
      args: spec.args,
      cwd: spec.cwd,
      env,
      graceMs: spec.graceMs,
      timeoutMs: spec.timeoutMs,
      signal: controller.signal,
    }).then(result => {
      entry.settled = true
      if (inflight.get(key) === entry) inflight.delete(key)
      const record = { ...result, at: now() }
      // An authoritative empty or failed probe must not leave a stale list behind
      // (a slot that logged out, changed account, or lost the model).
      if (result.exitCode !== 0 || result.entries.length === 0) cache.delete(key)
      // Only a clean, non-empty, non-truncated listing is worth caching: a busy
      // or transient failure must not answer the next ten minutes with stale
      // emptiness.
      if (entry.startedAt === generation && ttl > 0 && result.exitCode === 0
        && result.truncated !== true && result.entries.length > 0) {
        cache.set(key, record)
      }
      return { ...record, cached: false, ageMs: 0 }
    }, error => {
      entry.settled = true
      if (inflight.get(key) === entry) inflight.delete(key)
      throw error
    })
    inflight.set(key, entry)
    return entry
  }

  /**
   * @param request - `{key, env, refresh, signal}`; `key` is the slot id.
   * @returns catalog payload with cache metadata.
   */
  function read(request) {
    const { key, env, refresh = false, signal } = request
    // Check cancellation before the cache and before spawning: an aborted
    // caller must never observe data, and must never start a probe.
    if (signal != null && signal.aborted) return Promise.reject(abortError(signal))
    const hit = cache.get(key)
    if (refresh !== true && fresh(hit)) {
      return Promise.resolve({ ...hit, cached: true, ageMs: now() - hit.at })
    }
    let entry = inflight.get(key)
    if (entry === undefined) entry = start(key, env)
    entry.waiters += 1
    let released = false
    const release = () => {
      if (released) return
      released = true
      entry.waiters -= 1
      // The last interested caller left: stop the probe instead of letting it
      // hold the slot's lock for the rest of the timeout.
      if (entry.waiters <= 0 && entry.settled !== true) {
        // Drop it first: a caller arriving while the child is still shutting
        // down must start a fresh probe, not join the dying one.
        if (inflight.get(entry.key) === entry) inflight.delete(entry.key)
        entry.controller.abort()
      }
    }
    return abortable(entry.promise, signal, release)
  }

  /** Read an unexpired cached entry without probing. */
  function peek(key) {
    const hit = cache.get(key)
    return fresh(hit) ? { ...hit, cached: true, ageMs: now() - hit.at } : undefined
  }

  return {
    read,
    peek,
    clear: () => {
      generation += 1
      cache.clear()
      // Teardown also ends outstanding probes: a probe nobody will read must
      // not keep holding a slot's agy-acc lock. Entries are dropped first so a
      // late settlement can never evict a replacement probe.
      const entries = [...inflight.values()]
      inflight.clear()
      for (const entry of entries) entry.controller.abort()
    },
  }
}
