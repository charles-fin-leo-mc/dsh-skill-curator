/**
 * Signal distillation for background reviews.
 *
 * A full seeded fork is only cheap when the provider serves the inherited
 * prefix from cache. Measured on DSH sessions `firstRequest.cacheReadTokens`
 * stayed 0, so every review was a cold replay of the whole conversation — and a
 * long replay is not just expensive, it drowns the signal in source dumps and
 * webpage text. This module keeps what a reviewer actually decides on:
 *
 *   - what the user asked and how they corrected the result;
 *   - which tools were called, with the arguments that name the target;
 *   - the failures, the call that recovered from them, and the last successful
 *     verification calls — these keep their full command line and arguments;
 *   - the final conclusion.
 *
 * The last few successful outputs are quoted briefly: "the command that actually
 * fixed it" is exactly the detail a skill body is supposed to preserve, and a
 * one-line summary of the assistant's prose loses it. Everything else stays
 * elided, so the digest remains cheap.
 */

/** Characters one distilled pass may carry; roughly 5k tokens. */
export const DISTILL_MAX_CHARS = 20_000

/** The newest assistant conclusions are the ones worth quoting. */
const ASSISTANT_CLIP = 1_200
const FINAL_ASSISTANT_CLIP = 2_400
const USER_CLIP = 1_600
const ARG_CLIP = 240
const ERROR_CLIP = 600
const SUMMARY_CLIP = 4_000
/** A recovery or final-verification call keeps its whole command, up to this. */
const RICH_ARG_CLIP = 1_400
const RICH_EDIT_CLIP = 700
/** Successful output quoted for a rich call; enough to show proof, not a dump. */
const RESULT_CLIP = 320
const RICH_RESULT_LIMIT = 3
const RICH_FINAL_CALLS = 3
const RICH_RECOVERY_CALLS = 4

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

function clip(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}…`
}

function isCompactionCheckpoint(event) {
  const source = event?.data?.source ?? event?.data?.message?.source
  return source?.kind === 'compact-checkpoint'
}

/** The newest readable compaction summary and the index after it. */
function newestSummary(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (!isCompactionCheckpoint(events[index])) continue
    const text = blocksText(events[index]?.data?.content) || blocksText(events[index]?.data?.message?.content)
    if (text !== '') return { text, index }
  }
  return undefined
}

/**
 * Keep the arguments that identify what a call touched.
 *
 * The normal form is a one-liner: a digest is a map of the session, not a
 * replay. `rich` is for the calls that carry the answer — the retry after an
 * error and the final verification — where the exact command, regex, or edited
 * snippet is the thing a skill body must preserve.
 *
 * @param name - tool name.
 * @param raw - the serialized arguments.
 * @param options - `rich: true` keeps full commands and the edited text.
 * @returns a one-line summary (rich may span lines for a script).
 */
export function summarizeArguments(name, raw, options = {}) {
  const rich = options.rich === true
  const limit = rich ? RICH_ARG_CLIP : ARG_CLIP
  let args
  try {
    args = JSON.parse(String(raw ?? '{}'))
  } catch {
    return clip(raw, limit)
  }
  if (args === null || typeof args !== 'object') return clip(raw, limit)
  const pick = (key) => (typeof args[key] === 'string' ? args[key] : undefined)
  if (name === 'skill_manage') {
    return [pick('action'), pick('name'), pick('scope')].filter((part) => part !== undefined).join(' ')
  }
  if (name === 'read' || name === 'write' || name === 'edit' || name === 'glob' || name === 'grep') {
    if (rich && (name === 'edit' || name === 'write')) {
      const path = pick('file_path') ?? pick('path') ?? '?'
      const before = pick('old_string')
      const after = pick('new_string') ?? pick('content')
      if (before !== undefined || after !== undefined) {
        const parts = [path]
        if (before !== undefined) parts.push(`- ${clip(before, RICH_EDIT_CLIP)}`)
        if (after !== undefined) parts.push(`+ ${clip(after, RICH_EDIT_CLIP)}`)
        return parts.join('\n  ')
      }
      return path
    }
    return pick('file_path') ?? pick('path') ?? pick('pattern') ?? clip(raw, limit)
  }
  if (name === 'pwsh' || name === 'bash') {
    const command = pick('command') ?? pick('cmd')
    if (command === undefined) return clip(raw, limit)
    // A multi-line script is the procedure; keeping only line one turns a real
    // fix into a caption. Rich calls keep the script, ordinary calls stay cheap.
    return clip(rich ? command : command.split('\n')[0], limit)
  }
  if (name === 'skill') return pick('name') ?? clip(raw, limit)
  if (name === 'web_search' || name === 'anysearch_search') {
    return clip(pick('query') ?? (Array.isArray(args.queries) ? args.queries.join(' | ') : raw), limit)
  }
  if (name === 'task' || name === 'subagent') return clip(pick('description') ?? pick('prompt') ?? raw, rich ? limit : ARG_CLIP)
  const uuid = Object.keys(args).find((key) => typeof args[key] === 'string')
  return uuid === undefined ? clip(raw, limit) : `${uuid}=${clip(args[uuid], rich ? limit : 160)}`
}

/** A tool result that reports failure, in either of the two shapes seen. */
function isErrorResult(event) {
  if (event?.type !== 'tool/result') return false
  const error = event.data?.error
  return event.data?.message?.isError === true || (error !== null && typeof error === 'object')
}

/** One readable transcript line, or undefined when the event is noise. */
function distilledLine(event, options = {}) {
  switch (event?.type) {
    case 'user/message': {
      const text = blocksText(event.data?.content)
      return text === '' ? undefined : `[user] ${clip(text, USER_CLIP)}`
    }
    case 'assistant/message': {
      const text = blocksText(event.data?.message?.content)
      if (text === '') return undefined
      return `[assistant] ${clip(text, options.final === true ? FINAL_ASSISTANT_CLIP : ASSISTANT_CLIP)}`
    }
    case 'tool/call': {
      const name = String(event.data?.name ?? 'tool')
      const rich = options.richCalls?.has(event.data?.callId) === true
      return `[tool call] ${name} ${summarizeArguments(name, event.data?.arguments, { rich })}`
    }
    case 'tool/result': {
      const callId = event.data?.message?.toolCallId
      const name = options.callNames?.get(callId) ?? 'tool'
      const detail = blocksText(event.data?.message?.content)
      if (isErrorResult(event)) {
        const error = event.data?.error
        const reason = typeof error?.reason === 'string' ? error.reason : typeof error?.message === 'string' ? error.message : ''
        return `[tool error] ${name}: ${clip(reason || detail, ERROR_CLIP)}`
      }
      // Successful output is normally elided; only a rich call (the recovery or
      // the final verification) gets a short excerpt, and only a few of them.
      if (!options.richCalls?.has(callId) || detail.trim() === '') return undefined
      const budget = options.richResults
      if (budget !== undefined && budget.remaining <= 0) return undefined
      if (budget !== undefined) budget.remaining -= 1
      return `[tool result] ${name} (ok): ${clip(detail, RESULT_CLIP)}`
    }
    default:
      return undefined
  }
}

/**
 * Build the reviewer's distilled input from a session log.
 *
 * @param events - parsed session events, oldest first.
 * @param options - `maxChars`, and `now` for deterministic tests.
 * @returns the digest, or undefined when the session has nothing usable.
 */
export function buildDistilledReview(events, options = {}) {
  if (!Array.isArray(events) || events.length === 0) return undefined
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? Math.floor(options.maxChars) : DISTILL_MAX_CHARS
  const summary = newestSummary(events)
  const start = summary === undefined ? 0 : summary.index + 1
  const slice = events.slice(start)

  const callNames = new Map()
  for (const event of slice) {
    if (event?.type === 'tool/call' && typeof event.data?.callId === 'string') {
      callNames.set(event.data.callId, String(event.data.name ?? 'tool'))
    }
  }

  // Which calls carry the answer rather than just the plot:
  //   - the first tool call after an error (the retry that fixed it);
  //   - the last few calls that succeeded (the final verification).
  // These keep full arguments, and their successful output gets a short excerpt.
  const callResults = new Map()
  for (const event of slice) {
    if (event?.type !== 'tool/result') continue
    const id = event.data?.message?.toolCallId
    if (typeof id === 'string') callResults.set(id, { isError: isErrorResult(event) })
  }
  const richCalls = new Set()
  let awaitingRecovery = false
  let recoveries = 0
  for (const event of slice) {
    if (isErrorResult(event)) {
      awaitingRecovery = true
      continue
    }
    if (event?.type !== 'tool/call') continue
    const id = event.data?.callId
    if (awaitingRecovery && typeof id === 'string' && recoveries < RICH_RECOVERY_CALLS) {
      richCalls.add(id)
      recoveries += 1
    }
    awaitingRecovery = false
  }
  let finals = 0
  for (let index = slice.length - 1; index >= 0 && finals < RICH_FINAL_CALLS; index -= 1) {
    const event = slice[index]
    if (event?.type !== 'tool/call') continue
    const id = event.data?.callId
    if (typeof id !== 'string' || callResults.get(id)?.isError !== false) continue
    richCalls.add(id)
    finals += 1
  }
  const richResults = { remaining: RICH_RESULT_LIMIT }

  // Newest first: a review decides on the freshest evidence, and the final
  // assistant conclusion must survive the budget even in a huge session.
  const picked = []
  let chars = 0
  let dropped = 0
  let toolCalls = 0
  let errors = 0
  let finalAssistantSeen = false
  const lastAssistantIndex = (() => {
    for (let index = slice.length - 1; index >= 0; index -= 1) {
      if (slice[index]?.type === 'assistant/message' && blocksText(slice[index]?.data?.message?.content) !== '') return index
    }
    return -1
  })()

  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const event = slice[index]
    if (event?.type === 'tool/call') toolCalls += 1
    if (event?.type === 'tool/result' && (event.data?.message?.isError === true || event.data?.error !== undefined)) errors += 1
    const final = index === lastAssistantIndex && !finalAssistantSeen
    if (final) finalAssistantSeen = true
    const line = distilledLine(event, { callNames, final, richCalls, richResults })
    if (line === undefined) continue
    if (chars + line.length + 1 > maxChars && picked.length > 0) {
      dropped += 1
      continue
    }
    picked.push(line)
    chars += line.length + 1
  }

  if (picked.length === 0) return undefined
  picked.reverse()

  const head = []
  if (summary !== undefined) {
    head.push(
      'Earlier conversation summary (written by the harness when it compacted this session):',
      clip(summary.text, SUMMARY_CLIP),
      '',
    )
  }
  if (toolCalls > 0) {
    head.push(
      `(${toolCalls} tool call(s) in this window; ${errors} error(s) kept, ${richCalls.size} recovery/final call(s) keep full arguments, up to ${RICH_RESULT_LIMIT} successful output(s) quoted.)`,
      '',
    )
  }
  head.push(
    'Distilled activity digest:',
    'User messages, assistant conclusions, tool names with their target arguments, and tool errors. Recovery and final-verification calls keep their exact command, arguments, and a short success excerpt; other successful output is elided. Read a skill or file directly before relying on a detail that is not written here.',
    '',
  )
  return {
    transcript: [...head, ...picked].join('\n'),
    summaryUsed: summary !== undefined,
    replayedMessages: picked.length,
    dropped,
    toolCalls,
    errors,
    chars: chars + head.join('\n').length,
  }
}
