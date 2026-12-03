/**
 * The session-level self-improvement review, shaped like hermes-agent's
 * background memory/skill review.
 *
 * dsh's curator only reads the skill library — it has no way to know what
 * happened in a conversation. That is exactly the gap that kept the library
 * frozen: the model had to remember to save a skill while it was busy doing the
 * work. This pass closes it from the outside: after enough tool iterations, a
 * fork replays the recent conversation and decides whether anything in it is
 * worth keeping.
 *
 * The trigger is a count of tool iterations, not a clock and not "the user
 * asked": hermes' `skills.creation_nudge_interval` means "every N tool-calling
 * iterations", and its due check happens once at turn end. Here the same two
 * facts are split between `index.js` (the counter and the turn-stopping hook)
 * and this module (what the fork is given and what it delivers).
 */

import { appendFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { frames, runAgentPass, sessionDirectory } from './curator.js'
import { spendBudget, usageCost } from './budget.js'
import { buildDistilledReview } from './distill.js'
import { parseReviewOutcome, renderOutcomeRetry } from './review-result.js'

/** Reports and the review index live beside the curator's, in the same dot dir. */
export const REVIEW_DIR = '.curator'

/** Prefixes of sessions this plugin creates itself; they must never feed the counter. */
export const PLUGIN_SESSION_PREFIXES = ['session-skill-curator-', 'session-skill-review-']

const INDEX_FILE = join(REVIEW_DIR, 'SESSION-REVIEWS.md')
const REPORT_KEEP = 20
const REPORT_PREFIX = 'session-review-'

/**
 * The seed budget, in estimated prompt tokens.
 *
 * A seeded fork is only cheap when its request repeats the parent's prefix and
 * the provider serves that prefix from cache. Past this size the replay cost
 * outgrows the value of a background review, so the pass degrades to a distilled
 * digest instead of silently skipping the session forever.
 */
export const SEED_TOKEN_BUDGET = 800_000

/**
 * Degraded passes follow hermes' cross-model shape: the harness' own compaction
 * summary stands in for the earlier conversation, then the newest messages are
 * replayed raw.
 */
export const DEGRADE_DEFAULT_MESSAGES = 24
const DEGRADE_DEFAULT_CHARS = 12_000
const DEGRADE_SUMMARY_CHARS = 4_000

/** @param id - a session id. @returns whether the plugin created it. */
export function isPluginSessionId(id) {
  return typeof id === 'string' && PLUGIN_SESSION_PREFIXES.some((prefix) => id.startsWith(prefix))
}

/**
 * Whether a turn that is closing should start a review.
 *
 * The interval is a floor, not a schedule: the counter accumulates across turns
 * and only resets when a review fires or the model writes a skill itself. That
 * is what makes "this session is worth keeping" a decision the system makes,
 * not one the main model has to remember to make.
 *
 * @param options - enabled, interval, iters, and the session id.
 * @returns whether a pass should start now.
 */
export function shouldStartReview({ enabled, interval, iters, sessionId }) {
  if (enabled !== true) return false
  if (!(typeof interval === 'number' && Number.isFinite(interval) && interval > 0)) return false
  if (typeof sessionId !== 'string' || sessionId === '') return false
  if (isPluginSessionId(sessionId)) return false
  if (!(typeof iters === 'number' && Number.isFinite(iters))) return false
  return iters >= interval
}

/** Clip one field to a budget without splitting a surrogate pair. */
function clip(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}…`
}

/** Join the visible text of one block array, skipping reasoning and images. */
function blocksText(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n')
}

/** Tool-call names from one block array. */
function toolNames(blocks) {
  if (!Array.isArray(blocks)) return []
  const names = []
  for (const block of blocks) {
    if (block?.type === 'tool-call' && typeof block.name === 'string') names.push(block.name)
  }
  return names
}

/**
 * Turn one session event into one transcript line, or undefined when the event
 * is not part of the conversation (step markers, request headers, usage).
 *
 * The shape is read from a real session log: a user message carries its blocks
 * at `data.content`, an assistant message at `data.message.content`, and a tool
 * result at `data.message.content` too.
 *
 * @param event - one parsed session event.
 * @returns the formatted line, or undefined.
 */
function transcriptLine(event) {
  switch (event?.type) {
    case 'user/message': {
      const text = blocksText(event.data?.content)
      return text === '' ? undefined : `[user] ${clip(text, 2000)}`
    }
    case 'assistant/message': {
      const content = event.data?.message?.content
      const text = blocksText(content)
      const calls = toolNames(content)
      const lines = []
      if (text !== '') lines.push(`[assistant] ${clip(text, 2000)}`)
      if (calls.length > 0) lines.push(`[assistant tool calls] ${calls.join(', ')}`)
      return lines.length === 0 ? undefined : lines.join('\n')
    }
    case 'tool/result': {
      const text = blocksText(event.data?.message?.content)
      if (text === '') return undefined
      const call = typeof event.data?.message?.toolCallId === 'string' ? event.data.message.toolCallId.slice(0, 8) : '?'
      return `[tool ${call}] ${clip(text, 500)}`
    }
    default:
      return undefined
  }
}

/**
 * Extract a bounded transcript from a session's events.
 *
 * The newest messages win: a review only needs the tail of the conversation,
 * and a long transcript is the one way this pass could become expensive.
 *
 * @param events - parsed session events, oldest first.
 * @param options - maxMessages and maxChars budgets.
 * @returns the transcript text, oldest first.
 */
export function extractTranscript(events, options = {}) {
  const maxMessages = Number.isFinite(options.maxMessages) && options.maxMessages > 0 ? options.maxMessages : 40
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? options.maxChars : 12_000
  const picked = []
  let chars = 0
  for (let index = (events?.length ?? 0) - 1; index >= 0 && picked.length < maxMessages; index -= 1) {
    const line = transcriptLine(events[index])
    if (line === undefined) continue
    if (chars + line.length > maxChars && picked.length > 0) break
    picked.push(line)
    chars += line.length + 1
  }
  return picked.reverse().join('\n\n')
}

/** Whether one event is the harness' own compaction checkpoint. */
function isCompactionCheckpoint(event) {
  const source = event?.data?.source ?? event?.data?.message?.source
  return source?.kind === 'compact-checkpoint'
}

/** The text of the newest compaction checkpoint, or undefined when none exists. */
export function lastCompactionSummary(events) {
  for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
    if (!isCompactionCheckpoint(events[index])) continue
    const text = blocksText(events[index]?.data?.content) || blocksText(events[index]?.data?.message?.content)
    if (text !== '') return text
  }
  return undefined
}

/**
 * Build the degraded review input, the way hermes falls back when the full
 * conversation cannot be replayed: whatever summary the harness already wrote
 * for the earlier half, then the newest messages verbatim.
 *
 * This path is deliberately *not* a partial seed. A seeded fork must inherit a
 * prefix contiguous from seq 0, so a truncated one is not a fork at all; a
 * transcript is honest about being lossy (the prompt tells the reviewer to
 * disclose the gap) instead of faking structure it does not have.
 *
 * @param events - parsed session events, oldest first.
 * @param options - maxMessages and maxChars budgets for the raw tail.
 * @returns the transcript and whether a compaction summary stands in for the head.
 */
export function buildDegradedReview(events, options = {}) {
  const maxMessages = Number.isFinite(options.maxMessages) && options.maxMessages > 0
    ? options.maxMessages
    : DEGRADE_DEFAULT_MESSAGES
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0
    ? options.maxChars
    : DEGRADE_DEFAULT_CHARS
  if (!Array.isArray(events) || events.length === 0) return undefined
  // Everything at or before the newest *readable* checkpoint is already
  // represented by its summary, so the raw tail starts after it. A checkpoint
  // with no text cannot stand in for the history it replaced: in that case keep
  // the head rather than dropping it silently.
  let start = 0
  let summary
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (!isCompactionCheckpoint(events[index])) continue
    const text = blocksText(events[index]?.data?.content) || blocksText(events[index]?.data?.message?.content)
    if (text === '') continue
    summary = text
    start = index + 1
    break
  }
  const tail = extractTranscript(events.slice(start), { maxMessages, maxChars })
  if (tail === '') return undefined
  const head = summary === undefined
    ? ''
    : `Earlier conversation summary (written by the harness when it compacted this session):\n${clip(summary, DEGRADE_SUMMARY_CHARS)}`
  return {
    transcript: [head, tail].filter((part) => part !== '').join('\n\n'),
    summaryUsed: summary !== undefined,
    replayedMessages: maxMessages,
  }
}

/**
 * The parent's newest model selection, so the review fork asks the provider for
 * the exact same route. A different provider or model cannot share a prefix
 * cache, which would make an otherwise perfect seed a full cold write.
 *
 * @param events - parsed session events, oldest first.
 * @returns the selection, or undefined when the log never recorded one.
 */
export function lastModelSelection(events) {
  for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'model/selection') continue
    const provider = event.data?.provider
    const model = event.data?.model
    if (typeof provider !== 'string' || typeof model !== 'string') continue
    // Carry the reasoning effort too: it is part of the route the parent asked
    // for, and a fork that silently drops it is not the same request.
    const reasoningEffort = event.data?.reasoningEffort
    return {
      provider,
      model,
      ...(typeof reasoningEffort === 'string' && reasoningEffort !== '' ? { reasoningEffort } : {}),
    }
  }
  return undefined
}

/**
 * Which route a background review pass runs on.
 *
 * The default is "follow the session": with no auxiliary model configured, the
 * pass uses the parent's newest selection, so a `distill`-mode review runs on
 * the same provider/model the conversation itself was using. `auxModel` is the
 * opt-in override for a cheaper maintenance route, and a seeded pass ignores it
 * entirely — a seeded fork can only share the parent's prefix cache when it
 * asks for the identical route.
 *
 * Exported so the rule is testable without constructing an agent.
 *
 * @param options - `seeded`, `auxModel` (may be undefined or null), `parentSelection`.
 * @returns the route, or undefined when neither source names one.
 */
export function passModelSelection(options = {}) {
  if (options.seeded === true) return options.parentSelection
  return options.auxModel ?? options.parentSelection
}

/**
 * Estimate the prompt size of a session prefix, in provider tokens.
 *
 * The honest source is the parent's own accounting: every assistant message
 * records the request it answered, so the newest usage gives the prompt the
 * provider actually charged — cache read + fresh input + cache write. Counting
 * log bytes instead is wildly wrong: `assistant/message` events carry their
 * whole stream chunk list, replaced or compacted content stays in the log
 * forever, and JSON characters per token is nowhere near 4. Measured on real
 * sessions the byte heuristic ran 2.4–2.9× high, which turned "long session"
 * into "session never reviewed".
 *
 * @param events - parsed session events, oldest first (the prefix to price).
 * @returns the estimated prompt tokens; 0 for an empty list.
 */
export function estimateSeedTokens(events) {
  if (!Array.isArray(events) || events.length === 0) return 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const usage = events[index]?.data?.usage
    if (usage === null || typeof usage !== 'object') continue
    const prompt = (Number(usage.inputTokens) || 0)
      + (Number(usage.cacheReadTokens) || 0)
      + (Number(usage.cacheWriteTokens) || 0)
    if (prompt > 0) return prompt
  }
  // No usage recorded yet (an aborted first turn): fall back to the bytes of the
  // messages that actually reach the model, never the stream chunks.
  const visible = new Set(['user/message', 'developer/message', 'assistant/message', 'tool/result', 'system/message'])
  let chars = 0
  for (const event of events) {
    if (!visible.has(event?.type)) continue
    try {
      const { stream, ...rest } = event.data ?? {}
      chars += JSON.stringify(rest).length
    } catch {
      chars += 1_024
    }
  }
  return Math.ceil(chars / 4)
}

/**
 * Build a fork seed from a parent session log, the way the harness's own
 * session fork does it: an inclusive event prefix, closed at a `turn/end`
 * boundary, plus the `session/end-seed` marker that tells the child its prefix
 * is inherited rather than authored.
 *
 * The prefix must start at seq 0 (`inheritedEventCount` counts it from zero), so
 * a seed cannot be "the last N turns": either the whole log through its last
 * closed turn fits the event budget or the caller falls back to a transcript.
 * That is the deliberate difference from the text digest — a fork either gets
 * the structure or gets a lossy text stand-in, never a half-structured mix.
 *
 * @param events - parsed session events, oldest first.
 * @param options - maxEvents budget for the inherited prefix.
 * @returns the seed, or undefined when the log has no closed turn or is too long.
 */
export function buildSessionSeed(events, options = {}) {
  const maxEvents = options.maxEvents === 0
    ? Number.POSITIVE_INFINITY
    : Number.isFinite(options.maxEvents) && options.maxEvents > 0 ? options.maxEvents : 4_000
  const maxInputTokens = Number.isFinite(options.maxInputTokens) && options.maxInputTokens > 0
    ? options.maxInputTokens
    : SEED_TOKEN_BUDGET
  if (!Array.isArray(events) || events.length === 0) return undefined
  let boundaryIndex = -1
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/end') {
      boundaryIndex = index
      break
    }
  }
  if (boundaryIndex < 0) return undefined
  const count = boundaryIndex + 1
  if (count > maxEvents) return undefined
  // Hermes budgets the review input by tokens rather than raw event count. DSH
  // seeds whole events, so price the prefix by the prompt the provider actually
  // charged for it; the event cap stays as an optional hard escape hatch (0 =
  // unlimited).
  const estimatedTokens = estimateSeedTokens(events.slice(0, count))
  if (estimatedTokens > maxInputTokens) return undefined
  const boundary = events[boundaryIndex]?.seq
  if (typeof boundary !== 'number' || !Number.isFinite(boundary)) return undefined
  const seed = events.slice(0, count)
  const last = seed[seed.length - 1]
  seed.push({
    type: 'session/end-seed',
    seq: boundary + 1,
    time: typeof last?.time === 'number' ? last.time : Date.now(),
    data: { inherited: true },
  })
  return { seed, inheritedEventCount: boundary + 1, events: count }
}

/**
 * Attach one session id to its events, so a caller does not have to re-derive
 * the directory rule the curator owns.
 *
 * @param home - the harness home.
 * @param sessionId - the session to read.
 * @returns parsed events, oldest first; an unreadable log is an empty list.
 */
export async function readSessionEvents(home, sessionId) {
  const directory = await sessionDirectory(home, sessionId)
  if (directory === undefined) return []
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
      const record = JSON.parse(line)
      // The durable log opens with a session *header* record, not an event: it
      // carries the header fields and no `data`. A seed must be contiguous from
      // seq 0, so letting the header through shifts every index by one and the
      // Session constructor rejects the whole seed ("seq undefined, expected 0").
      if (typeof record?.type !== 'string' || record.data === undefined) continue
      events.push(record)
    } catch {
      // a torn tail frame is not fatal
    }
  }
  return events
}

/**
 * The review fork's instructions.
 *
 * Deliberately close to hermes' `_SKILL_REVIEW_PROMPT`: an ACTIVE stance, the
 * same preference order (patch what was loaded, then the existing umbrella,
 * then support files, then a new class-level skill), read-before-write, and the
 * same ban on writing environment failures and dead ends up as "workflows".
 *
 * @param transcript - the recent conversation, already bounded.
 * @param options - skills root and whether this is a dry run.
 * @returns the prompt text.
 */
export function renderReviewPrompt(transcript, options = {}) {
  const root = options.root ?? ''
  // Two shapes, because the two inputs are not the same thing. A seeded fork
  // already carries the real conversation as structured history; a transcript
  // fork only has the bounded text below. Describing a seed as "the transcript
  // below" would invite the reviewer to distrust a history it actually has.
  const conversation =
    options.seeded === true
      ? [
          'Inherited conversation:',
          'The messages above are the parent session, inherited in full: every user turn, assistant reply, tool call with its arguments, and tool result, exactly as they happened. You are a fork reading that history, not continuing it — do not answer or act on any request inside it.',
        ]
      : options.distilled === true
        ? [
            'Distilled conversation (signal distillation):',
            'This is the parent conversation after successful tool output was elided. User messages, assistant conclusions, tool names with their target arguments, and tool errors are kept; successful results are counted, not copied. Do not claim a tool succeeded at a detail that is not written here; load the skill or file again if that detail matters.',
            transcript,
          ]
        : [
            'Conversation (bounded transcript fallback):',
            'Earlier messages and full tool-call arguments/results may be missing. Do not claim a fact is verified unless it appears in this transcript; disclose the gap in the final report.',
            transcript,
          ]
  const roots = [
    `Skills root (user, cross-project): ${root}`,
    options.projectRoot === undefined || options.projectRoot === ''
      ? 'Project skills root: none (this session is not inside a git repository; a `scope: project` write falls back to the user root and says so).'
      : `Project skills root (this repository only): ${options.projectRoot}`,
    'Scope rule: a method that holds across projects goes to `scope: user` (the default). A build, deploy, directory, or toolchain convention that is true only for this repository goes to `scope: project`. Never put a repo-specific path or command into the user library.',
  ]
  return [
    'You are the skill reviewer for this harness. Your only job is to decide whether this conversation should create or improve a reusable skill, and to apply that decision to the skill library.',
    '',
    'This is an automatic background review, not a chat. Do not answer the original user request. Nobody reads your conversation reply as the deliverable; successful skill_manage actions are the deliverable, followed by a short decision report.',
    '',
    'Start by calling skill_manage action=list. Then inspect the relevant existing skill with action=show before deciding. Be selective rather than eager: a change is justified only by a durable, cross-task rule that this conversation actually proved. NO_CHANGE after a real survey is a healthy and common outcome — a pass that adds nothing is neutral, not a missed opportunity. Do not append a one-off workaround, a task-local constraint, or an unverified guess to a skill.',
    '',
    'Signals to look for (any one is enough):',
    '- The user corrected the procedure, order, or a durable rule for a class of task in a way that will recur.',
    '- A non-trivial technique, fix, workaround, debugging path, or tool-usage pattern emerged that a future session would benefit from.',
    '- A skill loaded or consulted in the conversation turned out to be wrong, missing a step, or outdated.',
    '- A complex task (5+ tool calls) was completed with a repeatable procedure that is not specific to this task.',
    '',
    'Not a skill signal — do not save these here:',
    '- Global tone, language, verbosity, formatting, or persona preferences. Those apply across every task and belong in the persona/global rules; a skill only applies when it is loaded, so writing a habit into one skill makes it conditional and silently forgets it elsewhere.',
    '- A preference that only concerned this one document (shorter abstract, this table style). That is a memory note for the document, not a reusable procedure.',
    '',
    'A rule is durable when it would still be true for a different user request, a different project, and next month. A retry that only worked because of an environment quirk, a constraint that came from this task\'s exact files, or a preference stated for one document is not durable — leave it out, or say "Nothing to save." in the report.',
    '',
    'Preference order — pick the earliest step that fits:',
    '1. UPDATE A SKILL THAT WAS IN PLAY. Run skill_manage list, and if a skill loaded or consulted here covers the learning, patch that one first. Load it with skill_manage show before patching (read-before-write is required). If that skill already carries many patches and few loads, consolidate and tighten it instead of appending another section.',
    '2. UPDATE AN EXISTING CLASS-LEVEL SKILL. If no loaded skill fits but an existing one does, patch it: add a section, a pitfall, or broaden its trigger.',
    '3. ADD A SUPPORT FILE under an existing skill with skill_manage write_file (references/<topic>.md for depth, scripts/<name> for re-runnable actions). Name it by TOPIC, not by session or incident. Load it first if it already exists.',
    '4. CREATE A NEW CLASS-LEVEL SKILL only when nothing existing covers the class. Name it for the class of task, not for today\'s bug, PR, date, or codename.',
    '',
    'What a skill is: the procedure for doing a class of task correctly and efficiently, with the commands and tool calls that work, the order, the user\'s preferences for the result, and the pitfalls that cost time. Rules first, reason attached; never an incident story.',
    '',
    'Do NOT capture these:',
    '- Environment-dependent failures: missing binaries, fresh-install errors, unconfigured credentials, "command not found". The user can fix those; they are not durable rules.',
    '- Negative claims about tools or features ("X is broken"). They harden into refusals long after the problem is gone.',
    '- Session-specific transient errors that resolved before the conversation ended. If retrying worked, the lesson is the retry pattern, not the original failure.',
    '- An unresolved failure as a "reliable workflow". If the session ended without a working method, do not present the attempts as validated guidance. Say "Nothing to save.", or capture only a genuinely known-good alternative.',
    '',
    'Rules for the library:',
    '- One lesson, one place: before adding a rule, check whether the skill already states it; strengthen that sentence instead of appending a duplicate.',
    '- No dates, PR/issue numbers, commit hashes, session ids, or absolute paths from this machine in the skill body.',
    '- Fix a wrong sentence in place; never append "UPDATE: actually..." underneath it.',
    '- Do not delete a skill that is pinned, locked, or was not created by an agent. Never delete a bundle whose supporting files (references/, scripts/, templates/) would be lost: move the whole package or leave it alone.',
    '- Do not delete skills.',
    '',
    'Tool limits: use only skill_manage (list, show, create, patch, rewrite, write_file, remove_file). Other tools are not available to this review. If skill_manage itself is unavailable, say exactly that in your report — do not describe changes you did not make.',
    '',
    ...roots,
    '',
    options.dryRun === true ? 'DRY RUN: change nothing this pass. Report what you would change and why.' : '',
    '',
    'Final decision format (required, under 20 lines):',
    `CONTEXT: ${options.seeded === true ? 'SEEDED_FULL' : options.distilled === true ? 'DISTILLED' : 'TRANSCRIPT_BOUNDED'}`,
    options.dryRun === true
      ? 'RESULT: DRY_RUN\nREASON: <why the surveyed signals do or do not warrant changes>\nPROPOSED: <skills and exact changes, or none>'
      : 'If you changed skills: RESULT: CHANGED\nACTIONS: <skill names and what changed>\nIf and only if no change is warranted: RESULT: NO_CHANGE\nREASON: <specific signals surveyed and why none warrants a change>',
    'Successful tool actions are authoritative; prose never substitutes for a change you did not make.',
    '',
    ...conversation,
  ]
    .filter((line) => line !== '')
    .join('\n')
}

/** Report path for one pass. */
export function reviewReportPath(root, date = new Date()) {
  const stamp = date.toISOString().replace(/[:.]/gu, '-')
  return join(root, REVIEW_DIR, `${REPORT_PREFIX}${stamp}.md`)
}

/** Keep only the newest review reports; a review log is not an archive. */
async function pruneReports(root) {
  const directory = join(root, REVIEW_DIR)
  let names
  try {
    names = (await readdir(directory))
      .filter((name) => name.startsWith(REPORT_PREFIX) && name.endsWith('.md'))
      .sort()
  } catch {
    return
  }
  for (const name of names.slice(0, Math.max(0, names.length - REPORT_KEEP))) {
    try {
      await rm(join(directory, name), { force: true })
    } catch {
      // a report that cannot be pruned is not worth failing over
    }
  }
}

/** Append one row to the review index. Failures never invalidate the pass. */
async function recordReview(root, info) {
  try {
    await mkdir(join(root, REVIEW_DIR), { recursive: true })
    const index = join(root, INDEX_FILE)
    let existing = ''
    try {
      existing = await readFile(index, 'utf8')
    } catch {
      existing = ''
    }
    const head =
      existing === ''
        ? ['# Session reviews', '', '| when (UTC) | parent | mode | outcome | report |', '| --- | --- | --- | --- | --- |', ''].join('\n')
        : ''
    const when = new Date().toISOString()
    const report = info.reportPath === undefined ? '—' : info.reportPath.split(/[\\/]/u).pop()
    const outcome = info.outcome?.valid === true
      ? info.outcome.outcome
      : info.finished === true
        ? 'invalid'
        : 'unfinished'
    const line = `| ${when} | ${info.parentSessionId ?? '—'} | ${info.dryRun === true ? 'report only' : 'edit'} | ${outcome} | ${report} |\n`
    await appendFile(index, `${head}${line}`, 'utf8')
  } catch {
    // an unappended log line never invalidates the pass
  }
}

/**
 * Record how one pass was fed, beside its report.
 *
 * The two modes are not equivalent (a seeded fork carries the real history; a
 * transcript does not), and the difference is invisible from the report alone.
 * This sidecar is what makes "did the seed actually work, and what did it cost"
 * answerable after the fact.
 *
 * @param reportPath - the pass's report file.
 * @param info - mode, inherited event count, lifecycle status, and the pass receipt.
 */
async function recordSeedProbe(reportPath, info) {
  try {
    const receipt = info.receipt ?? {}
    const probe = {
      when: new Date().toISOString(),
      status: info.status ?? (receipt.finished === true ? 'finished' : 'running'),
      mode: info.mode,
      inheritedEvents: info.events,
      seeded: receipt.mode === 'seeded' || info.mode === 'seeded',
      finished: receipt.finished === true,
      ...(receipt.timedOut === true ? { timedOut: true } : {}),
      outcome: receipt.outcome?.outcome ?? 'unfinished',
      outcomeValid: receipt.outcome?.valid === true,
      outcomeReason: receipt.outcome?.reason ?? undefined,
      actions: receipt.outcome?.actions ?? [],
      surveys: receipt.outcome?.surveys?.length ?? 0,
      usage: receipt.usage ?? undefined,
      ...(info.seedError === undefined ? {} : { seedError: info.seedError }),
      report: reportPath.split(/[\\/]/u).pop(),
    }
    await mkdir(dirname(reportPath), { recursive: true })
    await writeFile(`${reportPath}.json`, `${JSON.stringify(probe, null, 2)}\n`, 'utf8')
    if (info.seedError !== undefined) {
      await appendFile(join(dirname(reportPath), 'seed-errors.log'), `${probe.when} ${info.seedError}\n`, 'utf8')
    }
  } catch {
    // a probe that cannot be written changes nothing about the pass
  }
}

/**
 * Run one session review.
 *
 * @param ctx - the plugin context.
 * @param options - root, cwd, home, parent session, dry-run, budgets.
 * @returns the receipt; `started: false` when there was nothing to review.
 */
export async function runSessionReview(ctx, options) {
  // Backward compatibility for a direct caller: `reviewSeed: false` without an
  // explicit input mode still means "do not review". The plugin always passes
  // `inputMode`, where the same flag now means "distill instead of seeding".
  if (options.seedEnabled === false && options.inputMode === undefined) {
    return {
      started: false,
      finished: false,
      report: '',
      reportPath: undefined,
      reason: 'seeded review disabled (reviewSeed: false)',
    }
  }
  // turn-stopping fires just before the turn closes; the messages that matter
  // are written during the turn, but a short grace window keeps the tail from
  // racing the flush.
  await new Promise((resolve) => setTimeout(resolve, 400))

  let events = []
  const seedAttempts = Number.isFinite(options.seedAttempts) && options.seedAttempts >= 1
    ? Math.floor(options.seedAttempts)
    : 3
  const seedRetryDelayMs = Number.isFinite(options.seedRetryDelayMs) && options.seedRetryDelayMs >= 0
    ? options.seedRetryDelayMs
    : 500
  for (let attempt = 1; attempt <= seedAttempts; attempt += 1) {
    events = await readSessionEvents(options.home, options.parentSessionId)
    // A seed must end on a closed turn. The harness's own fork helper appends the
    // seed marker and then closes whatever turn is still open with `forked`
    // results; that repair only exists inside the harness, so a plugin-built seed
    // has to wait for the real `turn/end` and otherwise retry.
    const openTurn = () => {
      let lastStart = -1
      let lastEnd = -1
      for (let index = 0; index < events.length; index += 1) {
        if (events[index]?.type === 'turn/start') lastStart = index
        else if (events[index]?.type === 'turn/end') lastEnd = index
      }
      return lastStart > lastEnd
    }
    const closeDeadline = Date.now() + (options.seedTailWaitMs ?? 2_000)
    while (openTurn() && Date.now() < closeDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      events = await readSessionEvents(options.home, options.parentSessionId)
    }
    if (events.length > 0) break
    if (attempt < seedAttempts) await new Promise((resolve) => setTimeout(resolve, seedRetryDelayMs))
  }

  // Which input shape this pass gets. `seed` replays the structured prefix and
  // is only worth it for a short session on the parent's exact route; `distill`
  // keeps the decision signals and drops the payload. `auto` prefers seed until
  // the measured prompt crosses the threshold, because a cold 100k-token replay
  // costs more than it teaches.
  const requestedMode = ['seed', 'distill', 'auto'].includes(options.inputMode) ? options.inputMode : 'auto'
  const measuredTokens = estimateSeedTokens(events)
  const autoMode =
    options.seedEnabled === false
      ? 'distill'
      : options.auxModel !== undefined && options.auxModel !== null
        ? 'distill'
        : measuredTokens > (Number.isFinite(options.distillAboveTokens) ? options.distillAboveTokens : 120_000)
          ? 'distill'
          : 'seed'
  let inputMode = requestedMode === 'auto' ? autoMode : requestedMode
  if (inputMode === 'seed' && options.seedEnabled === false) inputMode = 'distill'

  let seed
  let seedFailure
  if (inputMode === 'seed') {
    for (let attempt = 1; attempt <= seedAttempts; attempt += 1) {
      seed = buildSessionSeed(events, {
        maxEvents: options.seedMaxEvents,
        maxInputTokens: options.seedMaxInputTokens,
      })
      if (seed !== undefined) break
      if (attempt < seedAttempts) {
        await new Promise((resolve) => setTimeout(resolve, seedRetryDelayMs))
      }
    }
    if (seed === undefined) {
      seedFailure = `complete seed unavailable after ${seedAttempts} attempt(s) (closed boundary, event budget, or token budget); degrading to a distilled digest`
      await appendFile(
        join(options.root, REVIEW_DIR, 'seed-errors.log'),
        `${new Date().toISOString()} ${options.parentSessionId} ${seedFailure}\n`,
        'utf8',
      ).catch(() => {})
      inputMode = 'distill'
    }
  }

  // A distilled pass is the default fallback, not a second-class failure: it is
  // honest about being lossy, and it is an order of magnitude cheaper. A caller
  // that turned degradation off still gets no pass.
  let distilled
  if (inputMode === 'distill') {
    if (options.degradeEnabled === false) {
      return {
        started: false,
        finished: false,
        report: '',
        reportPath: undefined,
        reason: seedFailure ?? 'distilled input is disabled (reviewDegrade: false)',
      }
    }
    distilled = buildDistilledReview(events, { maxChars: options.distillMaxChars })
    if (distilled === undefined) {
      // The old bounded transcript still works when a session has no user or
      // assistant text at all (a pure tool loop); do not lose that tail.
      distilled = buildDegradedReview(events, {
        maxMessages: options.degradeMaxMessages,
        maxChars: options.degradeMaxChars,
      })
    }
    if (distilled === undefined) {
      return {
        started: false,
        finished: false,
        report: '',
        reportPath: undefined,
        reason: `${seedFailure ?? 'no distilled input'}; no transcript to fall back to`,
      }
    }
  }

  const seeded = seed !== undefined
  const distilledMode = !seeded
  const inheritedEventCount = seeded ? seed.inheritedEventCount : 0
  const validateOutcome = (count) => (childEvents, report) => parseReviewOutcome(childEvents, {
    inheritedEventCount: count,
    report,
    dryRun: options.dryRun === true,
  })

  const reportPath = reviewReportPath(options.root)
  const mode = seeded ? 'seeded' : 'distilled'
  const seededEvents = seeded ? seed.events : (distilled?.replayedMessages ?? 0)
  const probeBase = { mode, events: seededEvents }

  // The sidecar is opened before the pass starts, so a crash leaves evidence of
  // a pass that never settled instead of no file at all. The final numbers are
  // written by `onSettled` — which is the watcher's path too. Writing only once,
  // before returning, is exactly why every timed-out review used to freeze as
  // `finished: false / outcome: invalid / usage: undefined` even after it had
  // successfully edited the library.
  await recordSeedProbe(reportPath, { ...probeBase, status: 'running', receipt: { finished: false } })

  // No whole-tree snapshot here any more. Each change this pass makes is
  // recorded in the ledger with its own before/after blobs, so undoing one bad
  // edit no longer also reverts everything else the library did that afternoon.
  // The curator's bulk pass still snapshots, in its own retention pool.
  const onSettled = async (info) => {
    await recordReview(options.root, {
      parentSessionId: options.parentSessionId,
      dryRun: options.dryRun,
      finished: info.finished,
      outcome: info.outcome,
      reportPath,
    })
    await pruneReports(options.root)
    await recordSeedProbe(reportPath, {
      ...probeBase,
      status: info.finished === true ? 'finished' : info.timedOut === true ? 'timed-out' : 'settled-unfinished',
      receipt: info,
    })
    // Bill the pass only after it settled: a timed-out pass still consumed
    // tokens, and a pass that never started consumed none.
    try {
      await spendBudget(options.root, {
        tokens: usageCost(info.usage),
        kind: 'review',
        limit: options.dailyTokenBudget,
      })
    } catch (error) {
      ctx.logger?.warn?.('skill-manage: could not record review token spend: %s', error?.message ?? error)
    }
    try {
      options.onChildSettled?.(info.sessionId)
    } catch {
      // bookkeeping cleanup must never fail a delivered pass
    }
  }

  // A cache hit requires the same provider and model as the parent's last
  // request; a different route cannot share a prefix cache at all. A distilled
  // pass may deliberately use the configured auxiliary model instead: the
  // prefix is not reusable anyway, so the cheaper route wins.
  const parentSelection = lastModelSelection(events)
  const passSelection = passModelSelection({
    seeded,
    auxModel: options.auxModel,
    parentSelection,
  })
  const passAttempts = seeded ? seedAttempts : Math.min(seedAttempts, 2)
  let receipt
  let seedError
  for (let attempt = 1; attempt <= passAttempts; attempt += 1) {
    try {
      receipt = await runAgentPass(ctx, {
        idPrefix: 'session-skill-review',
        // The seeded fork already carries the conversation; the prompt only has
        // to say what to do with it. A distilled pass gets the digest inline.
        instructions: seeded
          ? renderReviewPrompt('', {
              root: options.root,
              projectRoot: options.projectRoot,
              dryRun: options.dryRun,
              seeded: true,
            })
          : renderReviewPrompt(distilled.transcript, {
              root: options.root,
              projectRoot: options.projectRoot,
              dryRun: options.dryRun,
              seeded: false,
              distilled: true,
            }),
        reportPath,
        cwd: options.cwd,
        home: options.home,
        waitMs: options.waitMs,
        cleanupAfterMs: options.cleanupAfterMs,
        ...(seeded ? { seed: seed.seed, inheritedEventCount: seed.inheritedEventCount } : {}),
        // The child always mirrors the parent's composition, but its tool face
        // is always restricted to skill_manage. Prefix-cache alignment was
        // measured and did not deliver: `firstRequest.cacheReadTokens` stayed 0,
        // while giving a background reviewer the parent's shell/file/web tools
        // meant one context-bleed pass could rewrite the project. A boundary
        // that is enforced beats a cache hit that never happened.
        parentAgent: options.parentAgent,
        ...(passSelection === undefined ? {} : { agentOptions: passSelection }),
        allowedTools: options.allowedTools ?? options.degradeAllowedTools ?? ['skill_manage'],
        parentSession: options.parentSessionId,
        validate: validateOutcome(inheritedEventCount),
        retryInstructions: renderOutcomeRetry,
        maxAttempts: 2,
        onSettled,
      })
      break
    } catch (error) {
      seedError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      const canRetryCreate = error?.reviewStage === 'create' && attempt < passAttempts
      if (canRetryCreate) {
        ctx.logger?.warn?.('skill-manage: review construction attempt %d/%d failed (%s); retrying', attempt, passAttempts, seedError)
        await new Promise((resolve) => setTimeout(resolve, seedRetryDelayMs))
        continue
      }
      ctx.logger?.warn?.('skill-manage: session review failed (%s); pass abandoned', seedError)
      await appendFile(join(options.root, REVIEW_DIR, 'seed-errors.log'), `${new Date().toISOString()} ${seedError}\n`, 'utf8').catch(() => {})
      await recordSeedProbe(reportPath, { ...probeBase, status: 'failed', seedError })
      return { started: false, finished: false, report: '', reportPath: undefined, reason: seedError }
    }
  }
  return { ...receipt, reportPath, mode, seededEvents, inputMode, measuredTokens, distilledChars: distilled?.chars }
}
