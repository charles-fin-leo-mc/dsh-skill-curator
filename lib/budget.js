/**
 * Daily token fuse for background maintenance.
 *
 * A background reviewer must never be able to spend an unbounded amount of the
 * user's quota while they are away. The budget is one shared day bucket: every
 * pass that actually ran records its provider usage here, and both the review
 * trigger and the curator schedule consult it before starting another pass.
 *
 * The file lives under `.curator/` with the reports it governs. A corrupt or
 * missing file means "nothing spent today", never "block everything".
 */

import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { replaceFile } from './fsatomic.js'

export const BUDGET_PATH = join('.curator', 'budget.json')

/** @param usage - one pass's summed usage. @returns billable tokens. */
export function usageCost(usage) {
  if (usage === null || typeof usage !== 'object') return 0
  return ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'].reduce(
    (sum, key) => sum + (Number(usage[key]) || 0),
    0,
  )
}

/** UTC day key. A local day would reset at a different time for every user. */
export function dayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10)
}

/** One serialized read-modify-write lane per skills root. */
const lanes = new Map()

function enqueue(root, task) {
  const previous = lanes.get(root) ?? Promise.resolve()
  const run = previous.then(task, task)
  lanes.set(
    root,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

/** @param root - the skills root. @returns the stored budget state. */
async function readState(root) {
  try {
    const parsed = JSON.parse(await readFile(join(root, BUDGET_PATH), 'utf8'))
    if (parsed !== null && typeof parsed === 'object') return parsed
  } catch {
    // absent or corrupt: start a fresh day
  }
  return {}
}

function normalize(state, day) {
  if (state.day === day) {
    return {
      day,
      tokens: Number.isFinite(state.tokens) ? state.tokens : 0,
      passes: Number.isFinite(state.passes) ? state.passes : 0,
      reviewTokens: Number.isFinite(state.reviewTokens) ? state.reviewTokens : 0,
      curatorTokens: Number.isFinite(state.curatorTokens) ? state.curatorTokens : 0,
      updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : undefined,
    }
  }
  return { day, tokens: 0, passes: 0, reviewTokens: 0, curatorTokens: 0, updatedAt: undefined }
}

/**
 * How much of today's budget remains.
 *
 * @param root - the skills root.
 * @param options - `limit` (0 = unlimited) and `now`.
 * @returns `{ ok, used, limit, remaining, day, passes }`.
 */
export async function budgetStatus(root, options = {}) {
  const limit = Number.isFinite(options.limit) ? Math.max(0, options.limit) : 0
  const day = dayKey(options.now)
  const state = normalize(await readState(root), day)
  const remaining = limit <= 0 ? Number.POSITIVE_INFINITY : Math.max(0, limit - state.tokens)
  return {
    ok: limit <= 0 || state.tokens < limit,
    used: state.tokens,
    limit,
    remaining,
    day,
    passes: state.passes,
    reviewTokens: state.reviewTokens,
    curatorTokens: state.curatorTokens,
  }
}

/**
 * Record what one pass actually cost. Called after the pass settles, from the
 * same path that writes its report, so a crash cannot bill a pass twice.
 *
 * @param root - the skills root.
 * @param options - `tokens`, `kind` (`review` | `curator`), and `now`.
 * @returns the updated status.
 */
export async function spendBudget(root, options = {}) {
  const tokens = Math.max(0, Math.floor(Number(options.tokens) || 0))
  const kind = options.kind === 'curator' ? 'curator' : 'review'
  const day = dayKey(options.now)
  return enqueue(root, async () => {
    const state = normalize(await readState(root), day)
    state.tokens += tokens
    state.passes += 1
    if (kind === 'curator') state.curatorTokens += tokens
    else state.reviewTokens += tokens
    state.updatedAt = new Date().toISOString()
    await mkdir(dirname(join(root, BUDGET_PATH)), { recursive: true })
    await replaceFile(join(root, BUDGET_PATH), `${JSON.stringify(state, null, 2)}\n`)
    const limit = Number.isFinite(options.limit) ? Math.max(0, options.limit) : 0
    return {
      ok: limit <= 0 || state.tokens < limit,
      used: state.tokens,
      limit,
      remaining: limit <= 0 ? Number.POSITIVE_INFINITY : Math.max(0, limit - state.tokens),
      day,
      passes: state.passes,
      reviewTokens: state.reviewTokens,
      curatorTokens: state.curatorTokens,
    }
  })
}
