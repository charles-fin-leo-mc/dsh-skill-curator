/**
 * One-shot startup proof that a seeded fork actually mounts.
 *
 * The review pass is the real consumer, but it only runs after a session
 * accumulates enough tool calls, and its over-budget path deliberately degrades
 * to a bounded transcript. That combination would let a broken seed survive
 * several reviews looking healthy: the unit tests were green, the review still
 * produced a report, and nothing anywhere said "the seed never became a
 * session".
 *
 * This probe closes that gap without spending a model call: it takes the newest
 * durable session, builds the same seed the review would build, asks
 * `agentLoop.createAgent` to mount it, then disposes the agent and deletes its
 * directory. Mounting is the part that was unverified; if it succeeds, a seeded
 * review cannot fail for construction reasons.
 *
 * The result lands in `.curator/seed-selftest.json` — evidence, not a claim.
 */

import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { sessionDirectory } from './curator.js'
import { buildSessionSeed, readSessionEvents, SEED_TOKEN_BUDGET } from './review.js'

/**
 * Find the newest session directory that has a turn to inherit.
 *
 * @param home - the harness home.
 * @returns the session id, or undefined when nothing qualifies.
 */
async function newestSession(home) {
  const sessions = join(home, 'sessions')
  const candidates = []
  let workspaces
  try {
    workspaces = await readdir(sessions, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    let ids
    try {
      ids = await readdir(join(sessions, workspace.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const id of ids) {
      if (!id.isDirectory()) continue
      try {
        const info = await stat(join(sessions, workspace.name, id.name, 'session.v4.jsonl.zstd'))
        candidates.push({ id: id.name, mtime: info.mtimeMs })
      } catch {
        // no readable log: not a candidate
      }
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime)
  for (const candidate of candidates.slice(0, 5)) {
    const events = await readSessionEvents(home, candidate.id)
    const seed = buildSessionSeed(events, { maxEvents: 0, maxInputTokens: SEED_TOKEN_BUDGET })
    if (seed !== undefined) return { id: candidate.id, seed }
  }
  return undefined
}

/**
 * Mount one seeded fork and report the outcome.
 *
 * @param ctx - the plugin context.
 * @param options - home and skills root.
 * @returns the probe result; never throws.
 */
export async function runSeedSelfTest(ctx, options) {
  const result = { when: new Date().toISOString(), ok: false, budget: SEED_TOKEN_BUDGET }
  const loop = ctx.get('agentLoop')
  if (loop === undefined || typeof loop.createAgent !== 'function') {
    result.reason = 'this composition cannot create agents'
    await writeResult(options.root, result)
    return result
  }

  let selection
  try {
    selection = ctx.get('agentDefaultModel')?.currentSelection?.()
  } catch {
    selection = undefined
  }
  if (selection?.provider === undefined || selection?.model === undefined) {
    result.reason = 'no default model selection'
    await writeResult(options.root, result)
    return result
  }

  const source = await newestSession(options.home)
  if (source === undefined) {
    result.reason = 'no session with a closed turn to inherit'
    await writeResult(options.root, result)
    return result
  }

  const sessionId = `session-seed-probe-${Date.now().toString(36)}`
  let handle
  try {
    handle = await loop.createAgent(ctx, {
      sessionId,
      meta: { cwd: options.cwd, parentSession: source.id, isSeeded: true },
      agentOptions: { provider: selection.provider, model: selection.model },
      seed: source.seed.seed,
      inheritedEventCount: source.seed.inheritedEventCount,
    })
    result.ok = true
    result.source = source.id
    result.inheritedEvents = source.seed.events
  } catch (error) {
    result.reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  } finally {
    try {
      await handle?.dispose?.()
    } catch {
      // a probe that cannot release its agent is still a probe
    }
    const directory = await sessionDirectory(options.home, sessionId)
    if (directory !== undefined) {
      try {
        await rm(directory, { recursive: true, force: true })
      } catch {
        // the leftover directory is inert
      }
    }
  }

  await writeResult(options.root, result)
  return result
}

async function writeResult(root, result) {
  try {
    await mkdir(join(root, '.curator'), { recursive: true })
    await writeFile(join(root, '.curator', 'seed-selftest.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  } catch {
    // the probe is best effort; a missing file must not fail startup
  }
}
