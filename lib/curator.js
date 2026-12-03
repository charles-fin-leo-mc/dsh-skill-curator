/**
 * The background review pass, in the shape hermes-agent's curator LLM review
 * uses: a forked agent that reads the skill library, patches what drifted, and
 * reports — while the user's conversation is untouched.
 *
 * One DSH fact shapes everything here: an agent always owns a durable Session,
 * so a fork cannot be invisible the way hermes' auxiliary agent is. The Session
 * is therefore created, used, and then disposed, archived, and removed from
 * disk — the report is the only thing that survives.
 */

import { randomUUID } from 'node:crypto'
import { appendFile, readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { zstdDecompressSync as decompress } from 'node:zlib'
import { snapshotSkills } from './backup.js'
import { budgetStatus, spendBudget, usageCost } from './budget.js'

/** Where reports land, relative to the skills root. */
export const REPORT_DIR = '.curator'

/** Marker recording the last pass of any kind, automatic or manual. */
const PASS_FILE = join(REPORT_DIR, 'last-pass.json')

/** Reports kept on disk; older ones are pruned after each pass. */
const REPORT_KEEP = 20

/** Human-readable log of every pass, appended to rather than replaced. */
const INDEX_FILE = join(REPORT_DIR, 'INDEX.md')

const INSTRUCTIONS = [
  'You are the skill curator for this harness. Nobody reads your reply as chat; your job is a review.',
  '',
  'What you are given: mechanical findings measured from the skills directory — duplicates, oversized bodies, broken frontmatter, idle/LRU rows, high-churn skills, and supporting-file counts.',
  'What you decide, per finding: merge two copies, patch one skill, delete one that is superseded, or leave it alone. "No change" is a valid answer and often the right one.',
  '- Never delete a skill you cannot name as superseded.',
  '- Never rewrite a skill that is already correct.',
  '- `skill_manage show` returns a skill\'s whole SKILL.md; use it before judging one.',
  '- If you cannot call `skill_manage` at all, say exactly that in your report instead of describing changes you did not make.',
  '',
  'Hard rules:',
  '- Pinned and locked skills are untouchable: never delete, archive, or rewrite a locked skill; never delete a pinned one.',
  '- Skills not marked as agent-created are user data: do not delete them.',
  '- A skill bundle is a package. If it carries references/, scripts/, or templates/, a merge must move those files into the destination and rewrite relative paths; otherwise leave the bundle alone. Never merge only SKILL.md and drop the support files.',
  '- Prefer `restore` over recreating a deleted skill: archived bundles are restorable and deleting is not.',
  '- Deletion is a last resort. `archive` (soft, reversible) is the right move for a skill that is merely idle or superseded.',
  '- Global tone/language/verbosity preferences are not skills. They belong in the persona or global rules; do not add them to a skill or duplicate them across skills.',
  '',
  'Skills roots:',
  '- User (cross-project): {{ROOT}}',
  '- Project (this repository only): {{PROJECT}}',
  'Scope rule: a method that holds across projects is `scope: user` (the default). A build/deploy/directory convention true only for this repository is `scope: project`. Never put a repo-specific path into the user library.',
  '',
  '{{MODE}}',
  '{{DELIVERY}}',
  '',
  'Hard limits:',
  "- Nothing outside the skills directory; never touch the user's projects.",
  '- Every change goes through `skill_manage`, never a hand-written SKILL.md.',
  '',
  'Mechanical findings:',
  '{{FINDINGS}}',
].join('\n')

const EDIT = 'Make the changes you decided on, with `skill_manage`.'
const PREVIEW =
  'Change nothing this pass. Describe, one line per skill, what you would change and why.'

const DELIVER_SPEAK =
  'Deliver the report as your final message (under 60 lines: what changed, what was deleted, what you deliberately left alone).'

/**
 * The message shape a live inbox carries, read off a real session log rather
 * than guessed: `{ content, source, role, id }`, with `source.kind` naming the
 * origin. A message missing `source.kind` is what aborted a session once.
 *
 * @param text - the instruction text.
 * @returns a user message the agent loop accepts.
 */
export function userMessage(text) {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text }],
    source: { kind: 'user', rpcId: randomUUID() },
  }
}

/**
 * When the last pass of any kind started, whatever triggered it.
 *
 * The schedule keeps its own `state.lastRunAt`, but a manual `curate` never
 * touched it — so a hand-run review did not reset the interval, and the timer
 * could start a second pass minutes after the first. Both sources are consulted
 * by the idle gate now.
 *
 * @param root - the skills root.
 * @returns epoch millis, or 0 when no pass has been recorded.
 */
export async function lastPassAt(root) {
  try {
    const data = JSON.parse(await readFile(join(root, PASS_FILE), 'utf8'))
    const at = Date.parse(String(data?.at ?? ''))
    return Number.isFinite(at) ? at : 0
  } catch {
    return 0
  }
}

/** Keep the newest `keep` report files; a review log is not an archive. */
async function pruneReports(root, keep = REPORT_KEEP) {
  const directory = join(root, REPORT_DIR)
  let names = []
  try {
    names = (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.startsWith('report-') && entry.name.endsWith('.md'))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return
  }
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    try {
      await rm(join(directory, name), { force: true })
    } catch {
      // a report that cannot be pruned is not worth failing over
    }
  }
}

/** `|` would split a table cell; nothing else in a log line is load-bearing. */
function cell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replaceAll(/\s+/gu, ' ').trim()
}

/**
 * Record a finished pass, prune old reports, and append one line to the index.
 *
 * The index is what makes a later question answerable — "who changed this skill,
 * and when" — because the skills directory itself usually is not under version
 * control. Every failure here is swallowed: a pass that could not write its log
 * still changed the library, and the report is the primary record.
 *
 * @param root - the skills root.
 * @param info - how the pass ended.
 */
export async function recordDelivery(root, info) {
  const at = new Date()
  const stamp = at.toISOString()
  try {
    await mkdir(join(root, REPORT_DIR), { recursive: true })
    await writeFile(
      join(root, PASS_FILE),
      `${JSON.stringify(
        {
          at: stamp,
          finished: info.finished === true,
          readOnly: info.readOnly === true,
          report: info.reportPath === undefined ? undefined : basename(info.reportPath),
          snapshot: info.snapshot === undefined ? undefined : basename(info.snapshot),
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
  } catch {
    // the marker is an optimisation for the interval gate
  }

  await pruneReports(root).catch(() => {})

  try {
    const index = join(root, INDEX_FILE)
    let existing = ''
    try {
      existing = await readFile(index, 'utf8')
    } catch {
      existing = ''
    }
    const head =
      existing === ''
        ? ['# Curator passes', '', '| when (UTC) | mode | outcome | report | snapshot |', '| --- | --- | --- | --- | --- |', ''].join('\n')
        : ''
    const line = `| ${stamp} | ${info.readOnly === true ? 'report only' : 'edit'} | ${
      info.finished === true ? 'finished' : 'unfinished'
    } | ${cell(basename(info.reportPath ?? '')) || '—'} | ${cell(basename(info.snapshot ?? '')) || '—'} |\n`
    await appendFile(index, `${head}${line}`, 'utf8')
  } catch {
    // an unappended log line never invalidates the pass
  }
}

/**
 * Find the durable directory of one session id.
 *
 * The directory name is `<workspace slug>/<session id>`, and the slug is derived
 * from the working directory by a rule this plugin does not own. Scanning for
 * the exact id avoids reproducing that rule.
 * @param home - the harness home.
 * @param sessionId - the session to find.
 * @returns the directory, when it exists.
 */
export async function sessionDirectory(home, sessionId) {
  const sessions = join(home, 'sessions')
  let workspaces
  try {
    workspaces = await readdir(sessions, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    const candidate = join(sessions, workspace.name, sessionId)
    try {
      await readdir(candidate)
      return candidate
    } catch {
      // not in this workspace
    }
  }
  return undefined
}

/**
 * Extract the last assistant prose from a finished session log.
 *
 * The fallback that makes the pass useful even when the fork answers in text
 * instead of calling `write`. The log is a multi-frame zstd stream — one frame
 * per flush — so a whole-file decompress yields only the first frame.
 *
 * @param directory - the session directory.
 * @returns the last assistant text, or an empty string.
 */
export async function frames(path) {
  const buffer = await readFile(path)
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const offsets = []
  for (let index = 0; index + 4 <= buffer.length; index += 1) {
    if (buffer[index] === magic[0] && buffer[index + 1] === magic[1] && buffer[index + 2] === magic[2] && buffer[index + 3] === magic[3]) {
      offsets.push(index)
    }
  }
  let text = ''
  for (let frame = 0; frame < offsets.length; frame += 1) {
    const end = frame + 1 < offsets.length ? offsets[frame + 1] : buffer.length
    try {
      text += decompress(buffer.subarray(offsets[frame], end)).toString('utf8')
    } catch {
      // a torn tail frame is not fatal
    }
  }
  return text
}

/** Parse the durable event records of one session directory. */
async function durableEvents(directory) {
  let text
  try {
    text = await frames(join(directory, 'session.v4.jsonl.zstd'))
  } catch {
    return []
  }
  const events = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    try {
      const event = JSON.parse(line)
      if (typeof event?.type === 'string' && event.data !== undefined) events.push(event)
    } catch {
      // a torn tail record is not fatal
    }
  }
  return events
}

/**
 * Extract the last assistant prose from a finished session log.
 *
 * The fallback that makes the pass useful even when the fork answers in text
 * instead of calling `write`. The log is a multi-frame zstd stream — one frame
 * per flush — so a whole-file decompress yields only the first frame.
 *
 * @param directory - the session directory.
 * @returns the last assistant text, or an empty string.
 */
async function lastAssistantText(directory) {
  let text = ''
  try {
    text = await frames(join(directory, 'session.v4.jsonl.zstd'))
  } catch {
    return ''
  }

  let last = ''
  for (const line of text.split('\n')) {
    if (line === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type !== 'assistant/message') continue
    const blocks = event.data?.message?.content ?? []
    const prose = blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (prose !== '') last = prose
  }
  return last
}

/**
 * Sum one decoded session log's provider usage.
 *
 * A seeded child's log is not only the child's own work: the inherited prefix
 * is written into it first, at the parent's original seq. Summing every `usage`
 * line charged the whole parent conversation to the review, which is how one
 * pass recorded hundreds of requests and tripped the daily fuse. `afterSeq` is
 * the inherited boundary — only requests this agent issued itself count, and
 * `firstRequest` then describes this agent's first request instead of the
 * parent's first turn.
 *
 * Exported because the arithmetic is the bug-prone half and deserves a test
 * that does not need an agent, a provider, or a compressed log.
 *
 * @param lines - decoded JSONL lines (blank and non-usage lines are skipped).
 * @param afterSeq - highest inherited seq to ignore; -1 counts everything.
 * @returns summed usage plus the first counted request.
 */
export function sumUsageEvents(lines, afterSeq = -1) {
  const total = { requests: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
  const firstRequest = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  let firstSeen = false
  for (const line of lines) {
    if (!line.includes('"usage"')) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    const seq = Number(event?.seq)
    if (Number.isFinite(seq) && afterSeq >= 0 && seq <= afterSeq) continue
    const usage = event?.data?.usage
    if (usage === undefined || usage === null) continue
    total.requests += 1
    for (const key of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']) {
      if (typeof usage[key] === 'number') total[key] += usage[key]
    }
    if (!firstSeen) {
      firstSeen = true
      for (const key of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
        if (typeof usage[key] === 'number') firstRequest[key] = usage[key]
      }
    }
  }
  return { ...total, firstRequest }
}

/**
 * Run one review pass.
 *
 * The fork is started and awaited briefly. A pass that outlives the wait keeps
 * running: the report still lands, and cleanup still happens in its own
 * `finally`, so a slow pass cannot leak a session.
 *
 * @param ctx - the plugin context.
 * @param options - skills root, working directory, findings, and wait budget.
 * @returns the report text when it arrived in time, else a receipt.
 */
/**
 * Run one forked review agent to completion (or hand it to the watcher).
 *
 * The shared half of every background pass: create the agent, hand it the
 * instructions, read the report it leaves, and release its session. The caller
 * owns the snapshot before the pass and the delivery record after it, because
 * those differ between a library review and a session review.
 *
 * @param ctx - the plugin context.
 * @param options - instructions, report path, workspace/home, and wait budget.
 * @returns the report when it arrived in time, else a receipt.
 */
export async function runAgentPass(ctx, options) {
  const loop = ctx.get('agentLoop')
  if (loop === undefined || typeof loop.createAgent !== 'function') {
    throw new Error('this composition cannot create agents (agentLoop.createAgent is missing)')
  }

  await mkdir(dirname(options.reportPath), { recursive: true })

  // A fork without a route cannot assemble a prompt at all: the persona prefix
  // renders `{{model}}`, and an agent with no AgentOptions.model fails its first
  // turn with "prompt variable {{model}} has no value". The caller may hand in
  // the parent's own selection (a cache hit requires the identical route);
  // otherwise the configured default is what "use the configured model" means.
  let agentOptions = {}
  const inherited = options.agentOptions
  let defaultSelection
  try {
    defaultSelection = ctx.get('agentDefaultModel')?.currentSelection?.()
  } catch {
    defaultSelection = undefined
  }
  if (inherited?.model !== undefined) {
    agentOptions = {
      provider: inherited.provider ?? defaultSelection?.provider,
      model: inherited.model,
      ...(inherited.reasoningEffort === undefined ? {} : { reasoningEffort: inherited.reasoningEffort }),
    }
    if (agentOptions.provider === undefined) {
      throw new Error(`cannot start a review pass: no provider is known for model "${inherited.model}"`)
    }
  } else if (defaultSelection?.provider !== undefined && defaultSelection?.model !== undefined) {
    agentOptions = { provider: defaultSelection.provider, model: defaultSelection.model }
  }
  if (agentOptions.model === undefined) {
    throw new Error('cannot start a review pass: no default model selection is available')
  }

  const prefix = options.idPrefix ?? 'session-skill-curator'
  const id = `${prefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  const seeded = Array.isArray(options.seed) && options.seed.length > 0
  // The inherited prefix is copied into the child's own log with its original
  // seq, so a usage sum that does not skip it charges the whole parent
  // conversation to this background pass. That is what made one review on a
  // long session record hundreds of requests and blow the daily fuse; the
  // boundary is the first seq the child authored itself.
  const usageFloor = seeded
    ? (typeof options.inheritedEventCount === 'number' && options.inheritedEventCount >= 0 ? options.inheritedEventCount : 0)
    : -1
  // The child's header records the composition it runs under, exactly like a
  // harness subagent: that is what makes the lineage readable later, and what a
  // restore would use to rebuild the same prompt.
  let parentPreset = options.agentPreset
  if (parentPreset === undefined && options.parentAgent !== undefined) {
    try {
      parentPreset = options.parentAgent.ctx?.get('agentPresets')?.composedPreset?.(options.parentAgent.ctx)
    } catch {
      parentPreset = undefined
    }
  }
  const handle = await loop.createAgent(ctx, {
    sessionId: id,
    meta: {
      cwd: options.cwd,
      ...(parentPreset === undefined ? {} : { agentPreset: parentPreset }),
      // A seeded session's lineage is load-bearing: the header is what tells the
      // UI (and any later reader) that the prefix was inherited, not authored by
      // this agent. A degraded pass has a parent too — it just inherited no
      // prefix — so it keeps the lineage and records `isSeeded: false`.
      ...(options.parentSession === undefined
        ? {}
        : { parentSession: options.parentSession, isSeeded: seeded }),
    },
    setup: async (agentCtx) => {
      // The system prompt is part of the request prefix. Composing the child the
      // way the harness composes a subagent (same preset, else the parent's live
      // composition) is what makes a seeded fork repeat the parent's prompt
      // instead of replacing its first system node — a replaced node means the
      // whole prefix misses the provider cache, seed or no seed.
      const presets = agentCtx.get('agentPresets')
      if (options.agentPreset !== undefined && typeof presets?.mount === 'function') {
        await presets.mount(agentCtx, options.agentPreset)
      } else if (options.parentAgent?.ctx !== undefined && typeof presets?.composeFrom === 'function') {
        try {
          presets.composeFrom(agentCtx, options.parentAgent.ctx)
        } catch (error) {
          // Alignment is a cost optimization, not a correctness requirement: a
          // composition that cannot be copied still runs the review, it just
          // cannot promise the parent's prefix cache.
          agentCtx.logger?.warn?.('skill-manage: could not copy the parent composition (%s)', error?.message ?? error)
        }
      } else if (options.parentAgent !== undefined) {
        // Same reasoning as above: report the missing alignment, keep the pass.
        agentCtx.logger?.warn?.('skill-manage: agent-presets service missing; the review fork cannot mirror the parent system prompt')
      }
      // Every background pass gets the narrow tool face by default. It used to
      // be opt-in, and the one path that skipped it (the seeded review) handed a
      // background agent the parent's shell, file, and network tools.
      const tools = agentCtx.get('tools')
      if (tools === undefined || typeof tools.restrict !== 'function') {
        throw new Error('cannot start a review pass: scoped tool restrictions are unavailable')
      }
      const allowed = Array.isArray(options.allowedTools) && options.allowedTools.length > 0
        ? options.allowedTools
        : ['skill_manage']
      // Hard boundary, not a prompt request: the reviewer can survey and mutate
      // skills, but cannot answer the parent's task with shell/file/web tools.
      tools.restrict({ allow: allowed })
    },
    agentOptions,
    // The fork capability the harness already has: hand the child an exact
    // event prefix and it starts with that conversation as structured history —
    // tool calls with their arguments, tool results in full, not a text digest.
    ...(seeded
      ? {
          seed: options.seed,
          ...(typeof options.inheritedEventCount === 'number'
            ? { inheritedEventCount: options.inheritedEventCount }
            : {}),
        }
      : {}),
  }).catch((error) => {
    if (error instanceof Error) error.reviewStage = 'create'
    throw error
  })
  const agent = handle?.agent
  if (agent === undefined) {
    try {
      await handle?.dispose?.()
    } catch {
      // nothing to release
    }
    throw new Error('createAgent returned no agent')
  }

  // Completion is read from the durable log, not from `agent/status`: the fork
  // finished its turn while a status listener was still waiting for a running
  // frame it never saw.
  let released = false

  const cleanup = async () => {
    if (released) return
    released = true
    try {
      agent.dispose?.()
    } catch {
      // already down
    }
    try {
      await ctx.get('workspaceRegistry')?.archiveSession?.(id, { stopActivity: true })
    } catch {
      // archiving is best effort
    }
    const directory = await sessionDirectory(options.home, id)
    if (directory !== undefined) {
      try {
        await rm(directory, { recursive: true, force: true })
      } catch {
        // the report matters more than the directory
      }
    }
  }

  /**
   * Collect the pass's output and release its session.
   *
   * Waiting on `agent/status` proved unreliable — the fork finished its turn
   * while the parent still believed it was working — so completion is read from
   * the durable log instead: a `turn/end` is the one signal that cannot be
   * missed, because it is what the turn writes when it settles.
   *
   * @param options.write - whether a spoken answer may be written to the report file.
   * @param options.allowSpeech - whether the assistant text may stand as the report.
   */
  const collect = async ({ write, allowSpeech }) => {
    const directory = await sessionDirectory(options.home, id)
    if (directory === undefined) return { report: '', done: true, usage: undefined, outcome: undefined, lastSeq: -1 }

    let report = ''
    try {
      report = await readFile(options.reportPath, 'utf8')
    } catch {
      report = ''
    }
    if (report.trim() === '' && allowSpeech === true) {
      const spoken = await lastAssistantText(directory)
      if (spoken !== '') {
        report = spoken
        if (write) {
          // The fork's tool set may omit `write`; the parent has the filesystem,
          // so the report still lands where a later pass can find it.
          try {
            await writeFile(options.reportPath, `${spoken}\n`, 'utf8')
          } catch {
            // an unwritten report file is still a delivered report
          }
        }
      }
    }
    const events = await durableEvents(directory)
    const outcome = typeof options.validate === 'function'
      ? await options.validate(events, report)
      : undefined
    // Read usage before cleanup removes the directory: whether the inherited
    // prefix was served from cache or cold-written is the number that decides
    // if seeding actually pays for itself.
    return {
      report,
      done: true,
      usage: await sessionUsage(directory, usageFloor),
      outcome,
      lastSeq: events.at(-1)?.seq ?? -1,
    }
  }

  /**
   * Sum the pass's provider usage from its own durable log.
   *
   * The cache split is the only honest evidence for "inherit the parent
   * conversation and it is nearly free" — without it a seeded fork looks like a
   * cold replay of the whole session.
   *
   * A seeded child's log starts with the parent's events at their original seq,
   * so summing every `usage` line charges the parent's whole history to this
   * pass. `afterSeq` is the inherited boundary: only requests the child itself
   * issued count, which is also what makes `firstRequest` describe the child's
   * first request instead of the parent's.
   *
   * @param directory - the fork's session directory.
   * @param afterSeq - highest inherited seq to ignore; -1 counts everything.
   * @returns summed usage; zeroes when the log is unreadable.
   */
  const sessionUsage = async (directory, afterSeq = -1) => {
    try {
      const text = await frames(join(directory, 'session.v4.jsonl.zstd'))
      return sumUsageEvents(text.split('\n'), afterSeq)
    } catch {
      // usage is telemetry; a missing number must never fail a pass
      return sumUsageEvents([], afterSeq)
    }
  }

  /**
   * A settled child turn is what marks one review attempt complete.
   * @param directory - the session directory.
   * @param afterSeq - ignore inherited and already-consumed turn boundaries.
   * @returns whether a newer `turn/end` exists.
   */
  const settled = async (directory, afterSeq) => {
    try {
      const events = await durableEvents(directory)
      return events.some((event) => event.type === 'turn/end' && event.seq > afterSeq)
    } catch {
      return false
    }
  }

  const deliver = async (info) => {
    try {
      await options.onSettled?.(info)
    } catch (error) {
      ctx.logger?.warn?.('skill-manage: review delivery record failed: %s', error?.message ?? error)
    }
  }

  try {
    agent.followup(userMessage(options.instructions))

    const maxAttempts = Math.max(1, options.maxAttempts ?? 1)
    const deadline = Date.now() + (options.waitMs ?? 90_000)
    let afterSeq = seeded ? (options.inheritedEventCount ?? 0) : -1
    let attempts = 0
    let done = false
    let collected
    const retryIfInvalid = async (current) => {
      if (current.outcome?.valid !== false || attempts + 1 >= maxAttempts || typeof options.retryInstructions !== 'function') {
        return false
      }
      attempts += 1
      afterSeq = current.lastSeq
      await rm(options.reportPath, { force: true }).catch(() => {})
      agent.followup(userMessage(options.retryInstructions(current.outcome)))
      return true
    }
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2_500))
      const directory = await sessionDirectory(options.home, id)
      if (directory !== undefined && (await settled(directory, afterSeq))) {
        collected = await collect({ write: true, allowSpeech: true })
        if (await retryIfInvalid(collected)) continue
        done = true
        break
      }
    }

    // Only a settled turn may contribute its own words: a partial message from
    // a pass still in flight would be shipped as if it were the review.
    collected ??= await collect({ write: done, allowSpeech: done })
    const { report, usage, outcome } = collected
    if (report.trim() !== '' || done) {
      await cleanup()
      await deliver({ sessionId: id, finished: done, report, reportPath: options.reportPath, usage, outcome })
      return { sessionId: id, reportPath: options.reportPath, started: true, finished: done, report, usage, outcome }
    }

    // Still working. Keep watching instead of killing the pass: poll for the
    // settled turn, then collect and release. A pass that outlives the budget is
    // released anyway, or the session would outlive the reason for it.
    const cleanupAfterMs = Number.isFinite(options.cleanupAfterMs) && options.cleanupAfterMs >= 0
      ? options.cleanupAfterMs
      : 600_000
    // Exposed so a test can exercise the timeout path without waiting minutes.
    const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : 20_000
    const releaseAt = Date.now() + cleanupAfterMs
    const watch = async () => {
      const directory = await sessionDirectory(options.home, id)
      if (directory !== undefined && (await settled(directory, afterSeq))) {
        const current = await collect({ write: true, allowSpeech: true })
        if (await retryIfInvalid(current)) {
          const next = setTimeout(() => { void watch() }, pollMs)
          next.unref?.()
          return
        }
        await cleanup()
        await deliver({
          sessionId: id,
          finished: true,
          report: current.report,
          reportPath: options.reportPath,
          usage: current.usage,
          outcome: current.outcome,
        })
        return
      }
      if (Date.now() >= releaseAt) {
        // A pass that outlived its budget is still a pass that may have edited
        // the library. Collect whatever it produced, release it, and deliver an
        // explicit unfinished record — silently cleaning up here is what made a
        // timed-out review vanish from the index and leave its sidecar frozen.
        const current = await collect({ write: true, allowSpeech: true }).catch(() => ({
          report: '',
          usage: undefined,
          outcome: undefined,
        }))
        await cleanup()
        await deliver({
          sessionId: id,
          finished: false,
          timedOut: true,
          report: current.report,
          reportPath: options.reportPath,
          usage: current.usage,
          outcome: current.outcome,
        })
        return
      }
      const next = setTimeout(() => {
        void watch()
      }, pollMs)
      next.unref?.()
    }
    const timer = setTimeout(() => {
      void watch()
    }, pollMs)
    timer.unref?.()
    return { sessionId: id, reportPath: options.reportPath, started: true, finished: false, report: '', outcome }
  } catch (error) {
    // Any throw past createAgent would otherwise leak a session forever.
    await cleanup()
    throw error
  }
}

/**
 * A curator pass is only useful if it says what it did. The tool boundary also
 * means it cannot fall back to writing a file with an unrelated tool: the parent
 * persists the spoken report, so an empty report is the one honest failure.
 */
function validateCuratorReport(_events, report) {
  const text = String(report ?? '').trim()
  if (text === '') {
    return { valid: false, outcome: 'invalid', reason: 'the curator produced no report', actions: [], surveys: [] }
  }
  return { valid: true, outcome: 'reported', reason: 'report delivered', actions: [], surveys: [] }
}

function retryCuratorReport(failure) {
  return [
    'Your previous turn ended without a report.',
    String(failure?.reason ?? ''),
    'Do not ask a question and do not answer as chat.',
    'Reply with the pass report now: what changed, what was deleted, and what you deliberately left alone (under 60 lines).',
  ]
    .filter((line) => line !== '')
    .join('\n')
}

/**
 * Run one review pass over the skill library.
 *
 * The fork is started and awaited briefly. A pass that outlives the wait keeps
 * running: the report still lands, and cleanup still happens in its own
 * `finally`, so a slow pass cannot leak a session.
 *
 * @param ctx - the plugin context.
 * @param options - skills root, working directory, findings, and wait budget.
 * @returns the report text when it arrived in time, else a receipt.
 */
export async function runCurator(ctx, options) {
  const reportDir = join(options.root, REPORT_DIR)
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const reportPath = join(reportDir, `report-${stamp}.md`)

  // A bulk pass is preceded by a snapshot in its own retention pool. Session
  // reviews no longer write here, so review churn cannot prune the copy that
  // covers a curator edit. A failed snapshot does not stop the pass: the report
  // is still worth having, and the caller sees the warning.
  let snapshot
  if (options.readOnly !== true) {
    try {
      snapshot = await snapshotSkills(options.root, { keep: options.backupKeep ?? 5, pool: 'curator', reason: 'pre-curator' })
    } catch (error) {
      ctx.logger?.warn?.('skill-manage: could not snapshot before the curator pass: %s', error?.message ?? error)
      snapshot = undefined
    }
  }

  const instructions = INSTRUCTIONS
    .replace('{{MODE}}', options.readOnly === true ? PREVIEW : EDIT)
    // The child has no `write` tool any more: the parent persists the spoken
    // report, which removes the contradiction where the prompt asked for a tool
    // the composed agent did not have.
    .replace('{{DELIVERY}}', DELIVER_SPEAK)
    // Function replacements: a Windows path or a skill description may contain
    // `$&`/`$1`, which String.replace would interpret as a pattern.
    .replace('{{ROOT}}', () => options.root)
    .replace('{{PROJECT}}', () => options.projectRoot ?? '(none: not inside a git repository)')
    .replace(
      '{{FINDINGS}}',
      () => (options.findings.length === 0 ? '(none)' : options.findings.map((line) => `- ${line}`).join('\n')),
    )

  const receipt = await runAgentPass(ctx, {
    idPrefix: 'session-skill-curator',
    instructions,
    reportPath,
    cwd: options.cwd,
    home: options.home,
    waitMs: options.waitMs,
    cleanupAfterMs: options.cleanupAfterMs,
    // Hard boundary: a curator surveys and mutates skills, nothing else. Without
    // this it inherited the parent's whole tool face and could run shell commands.
    allowedTools: options.allowedTools ?? ['skill_manage'],
    // An auxiliary model is the point of a background pass: it should not burn
    // the main session's expensive route on maintenance.
    ...(options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions }),
    validate: validateCuratorReport,
    retryInstructions: retryCuratorReport,
    maxAttempts: 2,
    onSettled: async (info) => {
      await recordDelivery(options.root, {
        finished: info.finished,
        reportPath,
        snapshot,
        readOnly: options.readOnly,
      })
      try {
        await spendBudget(options.root, {
          tokens: usageCost(info.usage),
          kind: 'curator',
          limit: options.dailyTokenBudget,
        })
      } catch (error) {
        ctx.logger?.warn?.('skill-manage: could not record curator token spend: %s', error?.message ?? error)
      }
    },
  })

  return { reportPath, started: true, finished: receipt.finished, report: receipt.report, snapshot }
}

/**
 * The idle trigger, shaped like hermes' curator: nothing runs until the
 * interval has elapsed AND the harness has been quiet for a while, so the pass
 * never competes with the user's own work.
 *
 * Timing is deliberately coarse — one check every ten minutes — because the
 * decision is made in days, not seconds, and a fine-grained timer would only
 * add wake-ups.
 *
 * @param ctx - the plugin context.
 * @param options - root, cwd, home, findings factory, and the two intervals.
 * @returns nothing usable; the schedule lives on the plugin context.
 */
export async function startCuratorSchedule(ctx, options) {
  const statePath = join(options.root, REPORT_DIR, 'state.json')

  const readState = async () => {
    try {
      const parsed = JSON.parse(await readFile(statePath, 'utf8'))
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  // Writes are chained, not raced: the activity clock and a running pass can
  // both persist state, and two interleaved `writeFile` calls on one path can
  // leave a half-written JSON — which reads back as "no state" and defers the
  // next pass by a whole interval.
  let writing = Promise.resolve()
  const writeState = (state) => {
    writing = writing.then(async () => {
      try {
        await mkdir(dirname(statePath), { recursive: true })
        await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      } catch {
        // state is an optimisation, not a requirement
      }
    })
    return writing
  }

  const state = await readState()
  if (typeof state.lastRunAt !== 'number') {
    // First sighting defers a whole interval, as hermes' curator does: a fresh
    // install gets time to pin or disable before anything is touched.
    state.lastRunAt = Date.now()
    await writeState(state)
  }

  // The quiet clock survives a restart. It used to start at "now" on every
  // boot, and a desktop app is closed far more often than it stays open for the
  // full 120 minutes — so the LLM phase never found the window it was waiting
  // for. Persisting the last activity lets a due pass run on the first quiet
  // stretch after the app starts.
  const persistedActivity = Number(state.lastActivityAt)
  let lastActivityAt = persistedActivity
  if (!Number.isFinite(lastActivityAt) || lastActivityAt <= 0 || lastActivityAt > Date.now()) lastActivityAt = Date.now()
  let lastActivityWroteAt = 0
  let stop = () => {}
  const noteActivity = () => {
    lastActivityAt = Date.now()
    // `agent/status` is a hot event; the state file only needs to be recent
    // enough to survive a restart, so it is written at most every five minutes.
    if (lastActivityAt - lastActivityWroteAt < 300_000) return
    lastActivityWroteAt = lastActivityAt
    state.lastActivityAt = lastActivityAt
    void writeState(state)
  }
  state.lastActivityAt = lastActivityAt
  if (persistedActivity !== lastActivityAt) {
    lastActivityWroteAt = lastActivityAt
    await writeState(state)
  }
  try {
    const off = ctx.on('agent/status', () => noteActivity())
    if (typeof off === 'function') stop = off
  } catch {
    // without the event the idle gate still works from the timer's own ticks
  }

  /**
   * How long the library must be quiet before an automatic pass may start.
   *
   * With no live agent the app is idle by definition, so the configured gate is
   * capped at 15 minutes: waiting the full two hours after a cold start is what
   * kept Phase 2 from ever running on the desktop build.
   * @returns milliseconds.
   */
  const quietMs = () => {
    const configured = Number.isFinite(options.minIdleMinutes) && options.minIdleMinutes >= 0 ? options.minIdleMinutes : 120
    let effective = configured
    try {
      const agents = ctx.get('agents')?.list?.() ?? []
      if (agents.length === 0) effective = Math.min(configured, 15)
    } catch {
      // an unreadable registry keeps the configured gate
    }
    return effective * 60_000
  }

  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      const now = Date.now()

      // Phase 1, every tick: the deterministic lifecycle. It costs no model
      // call, so it has its own much shorter cadence than the LLM review and
      // runs while the library is otherwise idle. Archiving is a move, not a
      // delete, so a wrong call is one `restore` away.
      if (typeof options.maintain === 'function') {
        const lifecycleHours = Number.isFinite(options.lifecycleHours) && options.lifecycleHours > 0
          ? options.lifecycleHours
          : 24
        const due = now - Number(state.lifecycleRunAt ?? 0) >= lifecycleHours * 3_600_000
        const quiet = options.ignoreActivity === true || now - lastActivityAt >= quietMs()
        let agents = []
        try {
          agents = ctx.get('agents')?.list?.() ?? []
        } catch {
          agents = []
        }
        const idleEnough = options.ignoreActivity === true || !agents.some((agent) => agent?.status === 'running')
        if (due && quiet && idleEnough) {
          try {
            const result = await options.maintain()
            state.lifecycleRunAt = Date.now()
            state.lastMaintenance = result?.summary ?? 'ok'
            await writeState(state)
            ctx.logger?.info?.('skill-manage: lifecycle pass: %s', state.lastMaintenance)
          } catch (error) {
            state.lifecycleRunAt = Date.now()
            state.lastMaintenance = `failed: ${String(error?.message ?? error)}`
            await writeState(state)
            ctx.logger?.warn?.('skill-manage: lifecycle pass failed: %s', error?.message ?? error)
          }
        }
      }

      // Phase 2, interval-gated: the LLM pass. A manual pass records the same
      // marker, so it resets the interval too; otherwise the timer could start a
      // second pass minutes after a hand-run one.
      const last = Math.max(state.lastRunAt ?? 0, await lastPassAt(options.root))
      if (Date.now() - last < options.intervalHours * 3_600_000) return
      if (Date.now() - lastActivityAt < quietMs()) return
      try {
        const agents = ctx.get('agents')?.list?.() ?? []
        if (options.ignoreActivity !== true && agents.some((agent) => agent?.status === 'running')) return
      } catch {
        // an unreadable registry is not a reason to start work
      }

      const budget = await budgetStatus(options.root, { limit: options.dailyTokenBudget })
      if (!budget.ok) {
        // The fuse is per UTC day; report it once, then wait quietly.
        if (state.budgetWarnedDay !== budget.day) {
          state.budgetWarnedDay = budget.day
          state.lastBudgetSkip = `daily token budget exhausted (${budget.used}/${budget.limit})`
          await writeState(state)
          ctx.logger?.warn?.('skill-manage: curator skipped: %s', state.lastBudgetSkip)
        }
        return
      }
      const findings = await options.findingsFor()
      const receipt = await runCurator(ctx, {
        root: options.root,
        cwd: options.cwd,
        home: options.home,
        findings,
        projectRoot: options.projectRoot,
        // An automatic pass may be configured to only propose; that is the one
        // difference between "it reviews" and "it edits while you are away".
        readOnly: options.dryRun === true,
        backupKeep: options.backupKeep,
        waitMs: 150_000,
        agentOptions: options.agentOptions,
        dailyTokenBudget: options.dailyTokenBudget,
      })
      state.lastRunAt = Date.now()
      state.lastReport = receipt.reportPath
      state.lastFinished = receipt.finished === true
      state.lastSnapshot = receipt.snapshot
      await writeState(state)
      ctx.logger?.info?.('skill-manage: curator pass wrote %s', receipt.reportPath)
    } catch (error) {
      // A failed pass must not spin: record the attempt and wait a full interval.
      state.lastRunAt = Date.now()
      state.lastError = String(error?.message ?? error)
      await writeState(state)
      ctx.logger?.warn?.('skill-manage: curator pass failed: %s', error?.message ?? error)
    } finally {
      busy = false
    }
  }

  const timer = setInterval(() => {
    void tick()
  }, 10 * 60_000)
  timer.unref?.()
  // One early check, so a long-running session does not wait ten minutes to
  // find out the interval had already elapsed while the app was closed.
  const probe = setTimeout(() => {
    void tick()
  }, 5_000)
  probe.unref?.()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      clearInterval(timer)
      clearTimeout(probe)
      stop()
    })
  }
}
