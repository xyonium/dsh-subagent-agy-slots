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
import { errorText, exitCodeOf } from './run.js'

/** Keep a runaway listing bounded instead of buffering forever. */
const MAX_STDOUT_BYTES = 256 * 1024
/** `agy` prints the real failure early, then buries it in file-watcher spam. */
const MAX_STDERR_HEAD_BYTES = 4 * 1024
const MAX_STDERR_TAIL_BYTES = 1024

/** `agy models` needs a network round trip; measured ~2-9 s on a warm account. */
export const DEFAULT_MODELS_TIMEOUT_MS = 60_000

/** A model catalog is stable enough that 10 minutes saves most repeat calls. */
export const DEFAULT_MODELS_TTL_MS = 10 * 60 * 1000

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
      // A log line that happens to contain a tab is not a model id.
      if (id === '' || /\s/.test(id)) continue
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
    .find(line => /not logged|sign in|logged out|invalid_grant|unauthorized|permission denied|quota|rate limit|RESOURCE_EXHAUSTED|SLOT_BUSY|槽位|并发已满|busy/i.test(line))
  const line = useful ?? lines.at(-1)
  if (line === undefined) return ''
  return line.length > 240 ? `${line.slice(0, 240)}…` : line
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
 * @param meta - `{ageMs, cached, stderr, exitCode, command}` describing the probe.
 * @returns text for the tool result.
 */
export function formatCatalog(slot, rows, meta = {}) {
  const source = meta.cached === true ? `cached, ${ageText(meta.ageMs ?? 0)}` : 'live'
  if (rows.length === 0) {
    const command = String(meta.command ?? 'agy').split('/').pop()
    if (meta.exitCode === 75) {
      return `slot ${slot}: the account slot is busy with another agy process (\`${command} models\` exited 75). `
        + 'Retry after it finishes, use another slot, or raise AGY_SLOT_LOCK_PER_SLOT.'
    }
    const hint = meta.exitCode !== undefined && meta.exitCode !== 0
      ? `; \`${command} models\` exited ${meta.exitCode}`
      : ''
    const launcher = String(meta.command ?? '').split('/').pop()
    const login = launcher !== undefined && launcher.includes('agy-acc')
      ? `\`agy-acc ${slot} --check\``
      : '`agy login`'
    const detail = stderrHint(meta.stderr)
    const stderr = detail === '' ? '' : `\nDiagnostic: ${detail}`
    return `slot ${slot}: no models returned (${source})${hint}. The account may not be logged in — check it with ${login}.${stderr}`
  }
  const { groups, singles } = groupModels(rows)
  const lines = [`slot ${slot} — ${rows.length} models (${source})`]
  for (const group of groups) {
    const efforts = group.models.map(model => model.effort).join(' | ')
    lines.push(`${group.base} — ${group.name} — effort: ${efforts}`)
  }
  for (const single of singles) lines.push(`${single.id} — ${single.name}`)
  lines.push(
    '',
    'Pass a base id as `model` with an optional `effort`, or the suffixed id alone '
    + '(both work): antigravity({ model: "gemini-4-hydrogen", effort: "high" }) / antigravity({ model: "gemini-4-hydrogen-high" }).',
  )
  return lines.join('\n')
}

/**
 * Run one `agy models` probe and collect its stdout/stderr.
 *
 * @param spec - spawn function, argv, directory, environment, deadline.
 * @returns `{entries, stderr, exitCode, command}`; rejects only on spawn failure or timeout.
 */
function probeModels(spec) {
  const { spawn, command, args, cwd, env, graceMs, timeoutMs, signal } = spec
  return new Promise((resolve, reject) => {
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
      reject(new Error(`could not start \`${command} ${args.join(' ')}\`: ${errorText(error)}`))
      return
    }
    if (child?.stdout === undefined) {
      try {
        child?.terminate?.()
      } catch {
        /* nothing to terminate */
      }
      reject(new Error(`\`${command} ${args.join(' ')}\` produced no stdout stream`))
      return
    }

    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    let stdout = ''
    let stderrHead = ''
    let stderrTail = ''
    let timedOut = false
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
    child.stdout.on('data', onStdout)
    child.stderr?.on?.('data', onStderr)
    // A pipe error must not become an unhandled stream event on the host.
    child.stdout.on?.('error', () => {})
    child.stderr?.on?.('error', () => {})

    let settled = false
    let backstop
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.terminate?.()
      } catch {
        /* the ladder is best-effort here; the deadline is what matters */
      }
      // A provider that never settles `done` after termination must not hang
      // the tool: give the termination ladder one grace period, then answer.
      backstop = setTimeout(() => {
        finish(new Error(`\`${command} ${args.join(' ')}\` did not exit after being terminated`))
      }, Math.max(100, graceMs))
      if (typeof backstop.unref === 'function') backstop.unref()
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    /** Settle once, flushing any partial multi-byte tail. */
    const finish = (error, outcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (backstop !== undefined) clearTimeout(backstop)
      child.stdout?.off?.('data', onStdout)
      child.stderr?.off?.('data', onStderr)
      stdout += outDecoder.end()
      if (stdoutTruncated) {
        // Drop the partial final line so a cut id never looks like a model.
        const lastBreak = stdout.lastIndexOf('\n')
        stdout = lastBreak === -1 ? '' : stdout.slice(0, lastBreak + 1)
      }
      const stderrTailText = errDecoder.end()
      stderrHead = (stderrHead + stderrTailText).slice(0, MAX_STDERR_HEAD_BYTES)
      stderrTail = (stderrTail + stderrTailText).slice(-MAX_STDERR_TAIL_BYTES)
      if (error !== undefined) {
        reject(error)
        return
      }
      resolve({
        entries: parseModels(stdout),
        // Keep the early lines that name the real failure plus the newest line:
        // the middle of the stream is dominated by file-watcher noise.
        stderr: stderrTail === '' || stderrHead.includes(stderrTail) ? stderrHead : `${stderrHead}\n${stderrTail}`,
        exitCode: exitCodeOf(outcome),
        command,
      })
    }

    Promise.resolve(child.done).then(
      outcome => {
        if (timedOut) {
          finish(new Error(`\`${command} ${args.join(' ')}\` did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))}s`))
          return
        }
        finish(undefined, outcome)
      },
      error => {
        finish(new Error(`\`${command} ${args.join(' ')}\` failed: ${errorText(error)}`))
      },
    )
  })
}

/** Reject with the caller's abort reason without cancelling the shared probe. */
function abortable(promise, signal) {
  if (signal == null) return promise
  if (signal.aborted) {
    // The caller left before we attached a handler; keep the shared probe's
    // eventual rejection from becoming an unhandled rejection on the host.
    promise.catch(() => {})
    return Promise.reject(signal.reason ?? new Error('aborted'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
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
 * only abandons that caller's wait: the probe keeps running so a cancellation
 * cannot hand a truncated "no models" answer to the callers still waiting, and
 * a successful result is cached for the next call.
 *
 * @param spec - `{spawn, command, cwd, graceMs, timeoutMs, ttlMs, now}`.
 * @returns `{read, peek, clear}` where `read` resolves one slot's catalog.
 */
export function createCatalog(spec) {
  const cache = new Map()
  const inflight = new Map()
  const controllers = new Map()
  const now = typeof spec.now === 'function' ? spec.now : Date.now
  let generation = 0

  /**
   * @param request - `{key, env, refresh, signal}`; `key` is the slot id.
   * @returns catalog payload with cache metadata.
   */
  function read(request) {
    const { key, env, refresh = false, signal } = request
    // Check cancellation before the cache and before spawning: an aborted
    // caller must never observe data, and must never start a probe.
    if (signal != null && signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
    const startedAt = generation
    const hit = cache.get(key)
    if (refresh !== true && hit !== undefined && now() - hit.at < spec.ttlMs) {
      return Promise.resolve({ ...hit, cached: true, ageMs: now() - hit.at })
    }
    let running = inflight.get(key)
    if (running === undefined) {
      const controller = new AbortController()
      controllers.set(key, controller)
      running = probeModels({
        spawn: spec.spawn,
        command: spec.command,
        args: spec.args,
        cwd: spec.cwd,
        env,
        graceMs: spec.graceMs,
        timeoutMs: spec.timeoutMs,
        signal: controller.signal,
      }).then(result => {
        const record = { ...result, at: now() }
        inflight.delete(key)
        controllers.delete(key)
        // Only a clean listing is worth caching: exit 75 (busy) or a transient
        // failure must not answer the next ten minutes with stale emptiness.
        if (startedAt === generation && result.exitCode === 0) cache.set(key, record)
        return { ...record, cached: false, ageMs: 0 }
      }, error => {
        inflight.delete(key)
        controllers.delete(key)
        throw error
      })
      inflight.set(key, running)
    }
    return abortable(running, signal)
  }

  /** Read an unexpired cached entry without probing. */
  function peek(key) {
    const hit = cache.get(key)
    if (hit === undefined || now() - hit.at >= spec.ttlMs) return undefined
    return { ...hit, cached: true, ageMs: now() - hit.at }
  }

  return {
    read,
    peek,
    clear: () => {
      generation += 1
      cache.clear()
      // Teardown also ends outstanding probes: a probe nobody will read must
      // not keep holding a slot's agy-acc lock.
      for (const controller of controllers.values()) controller.abort()
      controllers.clear()
    },
  }
}
