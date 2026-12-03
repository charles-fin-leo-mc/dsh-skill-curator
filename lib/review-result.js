/**
 * Deterministic outcome contract for an automatic skill review.
 *
 * The model's prose is not evidence that a review happened. Hermes derives its
 * review summary from successful tool actions; this module gives dsh the same
 * property and also permits an explicit, surveyed no-change decision.
 */

const MUTATING_ACTIONS = new Set(['create', 'patch', 'rewrite', 'write_file', 'remove_file', 'delete'])
const SURVEY_ACTIONS = new Set(['list', 'show'])

function parseArguments(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return {}
  }
}

/**
 * Inspect only events authored after the inherited prefix.
 *
 * @param events - durable child events, oldest first
 * @param options - inherited cut, final report, and dry-run mode
 * @returns a validated outcome plus the successful actions observed in the log
 */
export function parseReviewOutcome(events, options = {}) {
  const inherited = Number.isFinite(options.inheritedEventCount) ? options.inheritedEventCount : 0
  const threshold = inherited > 0 ? inherited : -1
  const calls = new Map()
  const actions = []
  const surveys = []

  for (const event of Array.isArray(events) ? events : []) {
    if (!(typeof event?.seq === 'number' && event.seq > threshold)) continue
    if (event.type === 'tool/call' && event.data?.name === 'skill_manage') {
      const callId = event.data?.callId
      if (typeof callId === 'string') {
        calls.set(callId, { ...parseArguments(event.data.arguments), callId, seq: event.seq })
      }
      continue
    }
    if (event.type !== 'tool/result' || event.data?.message?.isError !== false) continue
    const callId = event.data?.message?.toolCallId
    const call = calls.get(callId)
    if (call === undefined) continue
    const action = String(call.action ?? '')
    if (MUTATING_ACTIONS.has(action)) {
      actions.push({ action, name: String(call.name ?? ''), filePath: call.file_path, callId, seq: event.seq })
    } else if (SURVEY_ACTIONS.has(action)) {
      surveys.push({ action, name: String(call.name ?? ''), callId, seq: event.seq })
    }
  }

  const report = String(options.report ?? '')
  const noChange = /^\s*RESULT:\s*NO_CHANGE\s*$/imu.test(report)
  const dryRun = /^\s*RESULT:\s*DRY_RUN\s*$/imu.test(report)
  const reason = /^\s*REASON:\s*\S+/imu.test(report)
  const contradictions = []
  if (noChange && actions.length > 0) contradictions.push('NO_CHANGE contradicts successful skill mutations')
  if (dryRun && actions.length > 0) contradictions.push('DRY_RUN contradicts successful skill mutations')

  if (contradictions.length > 0) {
    return { valid: false, outcome: 'invalid', reason: contradictions.join('; '), actions, surveys }
  }
  if (options.dryRun === true) {
    if (actions.length > 0) {
      return { valid: false, outcome: 'invalid', reason: 'dry-run review mutated the skill library', actions, surveys }
    }
    if (dryRun && reason && surveys.length > 0) {
      return { valid: true, outcome: 'dry-run', reason: 'explicit dry-run decision after surveying skills', actions, surveys }
    }
    return { valid: false, outcome: 'invalid', reason: 'dry-run review needs a skill survey and RESULT: DRY_RUN with REASON', actions, surveys }
  }
  if (actions.length > 0) {
    return { valid: true, outcome: 'changed', reason: 'successful skill_manage mutations observed', actions, surveys }
  }
  if (noChange && reason && surveys.length > 0) {
    return { valid: true, outcome: 'no-change', reason: 'explicit no-change decision after surveying skills', actions, surveys }
  }
  return {
    valid: false,
    outcome: 'invalid',
    reason: 'no successful skill mutation and no surveyed RESULT: NO_CHANGE decision',
    actions,
    surveys,
  }
}

/** One corrective turn after an invalid first review. */
export function renderOutcomeRetry(failure) {
  return [
    'Your previous turn did not complete a valid skill review.',
    String(failure?.reason ?? 'The review outcome was missing.'),
    'Do not answer the original user request. Survey the skill library with skill_manage list/show.',
    'Either apply a justified change with skill_manage, or finish with exactly:',
    'RESULT: NO_CHANGE',
    'REASON: <specific reason tied to the signals you inspected>',
  ].join('\n')
}
