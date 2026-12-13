/**
 * Staged background changes.
 *
 * The curator/review fork used to either write directly or not at all. Direct
 * writes to a human-authored or heavily used skill are the risky case: a bad
 * edit is only discovered after the fact, and the ledger's undo is a repair
 * tool, not a review gate. This module intercepts exactly that tier: the
 * proposed bytes land here instead of in the live file, and a human approves or
 * rejects them from the Web panel.
 *
 * One pending record is one file change. The record carries both sides, so an
 * approval is a compare-and-swap: if the skill changed while the proposal
 * waited, the approval is refused instead of overwriting the newer text.
 *
 * A compare-and-swap alone is the wrong gate for two staged proposals on the
 * same file. The second proposal is written against the same on-disk text as
 * the first (nothing is live yet), so approving the first invalidates the
 * second even when the two edits touch unrelated lines. Patches therefore also
 * carry the operation itself: when the exact before-state is gone, the patch is
 * replayed onto the current text as long as its anchor is still unique. A
 * rewrite or a removal has no such replay, and keeps the strict check.
 */

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'

import { replaceFile } from './fsatomic.js'
import { recordFileChange } from './ledger.js'
import { bumpPatch } from './usage.js'
import { mutateUsageFile } from './usagefile.js'

export const PENDING_DIR = join('.curator', 'pending')
const DECISION_FILE = join(PENDING_DIR, 'DECISIONS.md')
const MAX_BYTES = 1_500_000

let lastStampMs = 0
let stampSeq = 0

/** @param now - epoch millis. @returns a sortable, unique pending id. */
export function pendingId(now = Date.now()) {
  const ms = Math.max(now, lastStampMs)
  if (ms === lastStampMs) stampSeq += 1
  else {
    lastStampMs = ms
    stampSeq = 0
  }
  const stamp = stampSeq === 0 ? ms.toString(36) : `${ms.toString(36)}.${stampSeq.toString(36)}`
  return `${stamp}-${randomUUID().slice(0, 8)}`
}

/**
 * The queue position of one staged proposal.
 *
 * `at` only has millisecond resolution, so two proposals made in the same pass
 * can share it. Sorting on `at` alone then leaves their order to the directory
 * listing, which differs between filesystems — the queue can read as "the newer
 * one first" on Windows and the reverse on ext4, and the chained proposal is
 * compared against the wrong parent. The id carries the same millisecond plus a
 * per-millisecond sequence, so it orders a single pass strictly. Proposals
 * written by different processes in the same millisecond still share a
 * sequence; their ids break the tie, so the result stays deterministic.
 */
function pendingOrder(record) {
  const id = String(record?.id ?? '')
  const cut = id.lastIndexOf('-')
  const stamp = cut > 0 ? id.slice(0, cut) : id
  const [ms36, seq36] = stamp.split('.')
  const ms = Number.parseInt(ms36, 36)
  if (Number.isFinite(ms) && ms > 0) {
    const seq = Number.parseInt(seq36, 36)
    return ms * 1000 + (Number.isFinite(seq) && seq > 0 ? seq : 0)
  }
  const at = Date.parse(String(record?.at))
  return Number.isFinite(at) ? at * 1000 : 0
}

/**
 * Normalize the optional replayable operation of a staged patch.
 *
 * The bytes in `before`/`after` stay the review surface; this is what makes a
 * later approval possible when the file moved on. Anything malformed is simply
 * dropped, which degrades that record to the strict before-state check.
 *
 * @param value - `{ oldString, newString, replaceAll }` or the JSON spelling.
 * @returns the normalized operation, or undefined when there is nothing to replay.
 */
function normalizePatch(value) {
  if (value === null || typeof value !== 'object') return undefined
  const oldString = typeof value.oldString === 'string' ? value.oldString : value.old_string
  const newString = typeof value.newString === 'string' ? value.newString : value.new_string
  if (typeof oldString !== 'string' || oldString === '') return undefined
  if (typeof newString !== 'string') return undefined
  return {
    old_string: oldString,
    new_string: newString,
    replace_all: value.replaceAll === true || value.replace_all === true,
  }
}

function occurrencesOf(text, needle) {
  if (needle === '') return 0
  return text.split(needle).length - 1
}

function pathInside(root, relativePath) {
  const target = join(root, ...String(relativePath).split('/'))
  const rel = relative(root, target)
  if (rel.startsWith('..') || rel === '') throw new Error('pending record points outside the skills root')
  return target
}

async function writeRecord(root, record) {
  await mkdir(join(root, PENDING_DIR), { recursive: true })
  await replaceFile(join(root, PENDING_DIR, `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`)
}

async function appendDecision(root, line) {
  try {
    await mkdir(join(root, PENDING_DIR), { recursive: true })
    const file = join(root, DECISION_FILE)
    let head = ''
    try {
      await readFile(file, 'utf8')
    } catch {
      head = '# Staged change decisions\n\n| when (UTC) | id | skill | action | decision |\n| --- | --- | --- | --- | --- |\n\n'
    }
    await appendFile(file, `${head}${line}\n`, 'utf8')
  } catch {
    // the pending record is the source of truth; the log is an audit nicety
  }
}

/**
 * Put one proposed edit aside instead of applying it.
 *
 * @param root - the skills root.
 * @param info - actor, action, skill, absolute `file`, `before`/`after`
 *   (strings, or null for absent/removed), `scope`, `tier`, `reason`, and the
 *   optional replayable `patch` operation.
 * @returns the pending record.
 */
export async function stageFileChange(root, info) {
  const before = info.before === null || info.before === undefined ? null : String(info.before)
  const after = info.after === null || info.after === undefined ? null : String(info.after)
  const bytes = Buffer.byteLength(before ?? '') + Buffer.byteLength(after ?? '')
  if (bytes > MAX_BYTES) {
    throw new Error(
      `refusing to stage a ${Math.round(bytes / 1024)} KB change: the proposal is too large to review. Narrow the edit instead.`,
    )
  }
  const rel = relative(root, info.file).split('\\').join('/')
  if (rel.startsWith('..') || rel === '') throw new Error('refusing to stage a file outside the skills root')
  const patch = normalizePatch(info.patch)
  const dependsOn = typeof info.dependsOn === 'string' && info.dependsOn !== '' ? info.dependsOn : undefined
  const record = {
    id: pendingId(),
    at: new Date().toISOString(),
    actor: info.actor,
    action: info.action,
    skill: info.skill,
    scope: info.scope === 'project' ? 'project' : 'user',
    path: rel,
    before,
    after,
    ...(patch === undefined ? {} : { patch }),
    ...(dependsOn === undefined ? {} : { dependsOn }),
    tier: info.tier ?? 'protected',
    reason: String(info.reason ?? ''),
  }
  await writeRecord(root, record)
  return record
}

/**
 * The newest staged proposal for one file, or undefined.
 *
 * A staged proposal is invisible to the live tree, so a second edit to the same
 * file in the same background pass would otherwise be computed against text
 * that no longer represents what will be on disk once the first is approved.
 * The writer asks this first and computes against `after` instead, which chains
 * the queue: proposals are then approved in the order they were made.
 *
 * @param root - the skills root.
 * @param file - absolute path of the file the caller is about to write.
 * @returns the newest pending record for that path.
 */
export async function pendingHead(root, file) {
  const rel = relative(root, file).split('\\').join('/')
  if (rel.startsWith('..') || rel === '') return undefined
  return (await listPending(root)).find((record) => record.path === rel)
}

/**
 * A compact, human-reviewable diff for one pending record.
 *
 * This is not a general diff engine: it trims the common prefix and suffix and
 * shows the changed block with a little context, which is what an approver
 * needs to see. It is bounded so a large body cannot flood the panel.
 *
 * @param before - prior text, or null.
 * @param after - proposed text, or null.
 * @param options - `context` lines around the change and `maxLines`.
 * @returns `{ kind: ' ' | '-' | '+', text, line }` entries.
 */
export function pendingDiff(before, after, options = {}) {
  const context = Number.isFinite(options.context) ? Math.max(0, options.context) : 2
  const maxLines = Number.isFinite(options.maxLines) ? Math.max(1, options.maxLines) : 60
  const left = before === null || before === undefined ? [] : String(before).split('\n')
  const right = after === null || after === undefined ? [] : String(after).split('\n')
  let start = 0
  while (start < left.length && start < right.length && left[start] === right[start]) start += 1
  let endLeft = left.length
  let endRight = right.length
  while (endLeft > start && endRight > start && left[endLeft - 1] === right[endRight - 1]) {
    endLeft -= 1
    endRight -= 1
  }
  const rows = []
  const line = (kind, text, number) => ({
    kind,
    text: String(text ?? '').length > 500 ? `${String(text).slice(0, 500)}…` : String(text ?? ''),
    line: number,
  })
  const from = Math.max(0, start - context)
  for (let index = from; index < start; index += 1) rows.push(line(' ', left[index], index + 1))
  for (let index = start; index < endLeft; index += 1) rows.push(line('-', left[index], index + 1))
  for (let index = start; index < endRight; index += 1) rows.push(line('+', right[index], index + 1))
  const to = Math.min(left.length, endLeft + context)
  for (let index = endLeft; index < to; index += 1) rows.push(line(' ', left[index], index + 1))
  const truncated = rows.length > maxLines
  return { rows: rows.slice(0, maxLines), truncated, removed: endLeft - start, added: endRight - start }
}

/**
 * Every pending proposal under one root, newest first.
 * @param root - the skills root.
 * @returns parsed records; a torn record is skipped.
 */
export async function listPending(root) {
  let names = []
  try {
    names = (await readdir(join(root, PENDING_DIR))).filter((name) => name.endsWith('.json'))
  } catch {
    return []
  }
  const records = []
  for (const name of names) {
    try {
      const record = JSON.parse(await readFile(join(root, PENDING_DIR, name), 'utf8'))
      if (typeof record?.id === 'string' && typeof record?.path === 'string') records.push(record)
    } catch {
      // one unreadable proposal must not hide the others
    }
  }
  return records.sort(
    (left, right) =>
      pendingOrder(right) - pendingOrder(left) || String(right.id).localeCompare(String(left.id)),
  )
}

/** @param root - the skills root. @param id - full pending id (prefix allowed). */
export async function readPending(root, id) {
  const needle = String(id ?? '').trim()
  if (needle === '') return undefined
  const records = await listPending(root)
  return records.find((record) => record.id === needle) ?? records.find((record) => record.id.startsWith(needle))
}

async function dropRecord(root, id) {
  await rm(join(root, PENDING_DIR, `${id}.json`), { force: true })
}

/**
 * Replay a staged patch onto text that has moved on since it was written.
 *
 * The anchor must still be unique in the current text: zero occurrences means
 * the reviewed region is gone, more than one means the edit would land in the
 * wrong place. Both are refusals, not guesses.
 *
 * @param record - the pending record.
 * @param current - the live text, or null when the file is absent.
 * @returns the patched text, or undefined when no faithful replay exists.
 */
function replayStagedPatch(record, current) {
  if (current === null) return undefined
  if (record.action !== 'patch') return undefined
  const patch = normalizePatch(record.patch)
  if (patch === undefined) return undefined
  const hits = occurrencesOf(current, patch.old_string)
  if (hits === 0) return undefined
  if (hits > 1 && patch.replace_all !== true) return undefined
  return patch.replace_all
    ? current.split(patch.old_string).join(patch.new_string)
    : current.replace(patch.old_string, () => patch.new_string)
}

/**
 * The refusal for an approval whose before-state is gone.
 *
 * Three different situations used to produce the same sentence, and only one of
 * them is about the file changing underneath the reviewer:
 *
 * - the proposal it was written on top of is still queued → approve that first;
 * - that proposal is gone (rejected, or approved and then edited further) →
 *   this proposal has no base left to land on, and only a new review can help;
 * - nothing is known about its base (a record staged before `dependsOn`
 *   existed) → fall back to "re-run the review".
 */
async function staleApprovalMessage(root, record) {
  const base = `"${record.skill}" changed while this proposal waited; the live file no longer matches the reviewed before-state.`
  const pending = await listPending(root)
  const predecessor =
    typeof record.dependsOn === 'string' && record.dependsOn !== ''
      ? record.dependsOn
      : pending.find((other) => other.id !== record.id && other.path === record.path && other.after === record.before)?.id
  if (predecessor === undefined) return `${base} Re-run the review instead of approving stale bytes.`
  if (pending.some((other) => other.id === predecessor)) {
    return `${base} Approve the earlier pending change ${predecessor} for the same file first, then approve this one.`
  }
  return `${base} This proposal was written on top of pending change ${predecessor}, which is no longer in the queue: it was rejected, or it landed and the file changed again. Re-run the review instead of applying it onto a base that does not exist.`
}

/**
 * Apply one staged change, but only if the live file still matches the proposal.
 *
 * A patch whose exact before-state is gone is replayed instead of refused: that
 * is the normal outcome when several proposals on the same file were staged
 * together and the first one changed the bytes this one was written against.
 *
 * @param root - the skills root.
 * @param id - pending id or unique prefix.
 * @param options - `approvedBy` label for the ledger.
 * @returns the applied record and a one-line description.
 */
export async function applyPending(root, id, options = {}) {
  const record = await readPending(root, id)
  if (record === undefined) throw new Error(`no pending change matches ${JSON.stringify(id)}`)
  const target = pathInside(root, record.path)
  let current = null
  try {
    current = await readFile(target, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  let rebased = false
  let next = record.after
  if (current !== record.before) {
    next = replayStagedPatch(record, current)
    if (next === undefined) throw new Error(await staleApprovalMessage(root, record))
    rebased = true
  }
  if (next === null) await rm(target, { force: true })
  else {
    await mkdir(join(target, '..'), { recursive: true })
    await replaceFile(target, next)
  }
  await recordFileChange(
    root,
    { actor: options.approvedBy ?? 'human', action: record.action, skill: record.skill, file: target },
    current,
    next,
  )
  // The edit landed: it is a real patch now, even though the proposal was
  // staged. Counting it only in the ledger would make the maintenance report
  // describe a file that did change.
  await mutateUsageFile(root, (usage, now) => bumpPatch(usage, record.skill, now, false, { actor: 'panel' }))
  await dropRecord(root, record.id)
  await appendDecision(
    root,
    `| ${new Date().toISOString()} | ${record.id} | ${record.skill} | ${record.action} | approved${rebased ? ' (rebased)' : ''} |`,
  )
  return {
    record,
    rebased,
    description: `applied ${record.action} to ${record.skill} from ${basename(record.path)}${rebased ? ', rebased onto the current file' : ''}`,
  }
}

/**
 * Discard one staged change without touching the live skill.
 * @param root - the skills root.
 * @param id - pending id or unique prefix.
 * @returns the rejected record.
 */
export async function rejectPending(root, id) {
  const record = await readPending(root, id)
  if (record === undefined) throw new Error(`no pending change matches ${JSON.stringify(id)}`)
  await dropRecord(root, record.id)
  await appendDecision(
    root,
    `| ${new Date().toISOString()} | ${record.id} | ${record.skill} | ${record.action} | rejected |`,
  )
  return record
}
