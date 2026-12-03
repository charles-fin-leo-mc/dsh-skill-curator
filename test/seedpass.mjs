/**
 * Contract test for the seeded pass: what the plugin hands `agentLoop.createAgent`.
 *
 * Run with `node test/seedpass.mjs`. The harness's own fork passes `seed`,
 * `inheritedEventCount`, and a seeded `meta`; this asserts the plugin now does
 * the same, without needing a live host. It cannot prove the fork renders
 * correctly — only the real harness can — but it does prove the call shape, and
 * that failure of the seed path is distinguishable from success.
 */

import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { runAgentPass, runCurator } from '../lib/curator.js'
import { runSeedSelfTest } from '../lib/seed-probe.js'
import { parseReviewOutcome, renderOutcomeRetry } from '../lib/review-result.js'
import { runSessionReview } from '../lib/review.js'

let failures = 0
let checks = 0

function ok(condition, label) {
  checks += 1
  if (condition) {
    console.log(`  ok    ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL  ${label}`)
}

const scratch = await mkdtemp(join(tmpdir(), 'skill-manage-seedpass-'))

/** A ctx narrow enough to exercise runAgentPass and nothing else. */
function makeCtx(createAgent) {
  return {
    get(key) {
      if (key === 'agentLoop') return { createAgent }
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      return undefined
    },
    logger: { warn() {}, info() {} },
  }
}

try {
  const seed = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'turn/end', seq: 2, time: 3, data: { turn: 1 } },
    { type: 'session/end-seed', seq: 3, time: 3, data: { inherited: true } },
  ]

  console.log('a seeded pass hands the fork its inherited prefix')
  let captured
  const ctx = makeCtx(async (_owner, options) => {
    captured = options
    return {
      agent: { id: options.sessionId, followup() {}, dispose() {} },
      dispose: async () => {},
    }
  })

  const receipt = await runAgentPass(ctx, {
    idPrefix: 'session-skill-review',
    instructions: 'review it',
    reportPath: join(scratch, '.curator', 'report.md'),
    cwd: scratch,
    home: scratch,
    waitMs: 10,
    seed,
    inheritedEventCount: 3,
    parentSession: 'session-parent',
  })

  ok(Array.isArray(captured?.seed) && captured.seed.length === seed.length, 'seed reaches createAgent')
  ok(captured?.inheritedEventCount === 3, 'inheritedEventCount reaches createAgent')
  ok(captured?.meta?.parentSession === 'session-parent', 'parentSession reaches the session header meta')
  ok(captured?.meta?.isSeeded === true, 'isSeeded marks the inherited prefix')
  let restriction
  captured.setup({ get: () => ({ restrict: (filter) => { restriction = filter } }) })
  ok(restriction?.allow?.join(',') === 'skill_manage', 'the child tool surface is restricted to skill_manage')
  ok(receipt?.started === true, 'the pass still starts when no report arrives in time')

  console.log('an unseeded pass keeps the old call shape')
  captured = undefined
  const plainCtx = makeCtx(async (_owner, options) => {
    captured = options
    return { agent: { id: options.sessionId, followup() {}, dispose() {} }, dispose: async () => {} }
  })
  await runAgentPass(plainCtx, {
    idPrefix: 'session-skill-curator',
    instructions: 'review the library',
    reportPath: join(scratch, '.curator', 'report2.md'),
    cwd: scratch,
    home: scratch,
    waitMs: 10,
  })
  ok(captured?.seed === undefined, 'no seed without one')
  ok(captured?.inheritedEventCount === undefined, 'no inherited cut without a seed')
  ok(captured?.meta?.isSeeded === undefined, 'the session is not marked seeded')

  console.log('an invalid first review gets one corrective turn and stale prose is discarded')
  const retryHome = join(scratch, 'retry-home')
  const retryReport = join(retryHome, 'report.md')
  let followups = 0
  let retryDirectory
  const retryCtx = {
    get(key) {
      if (key === 'agentLoop') {
        return {
          createAgent: async (_owner, options) => {
            retryDirectory = join(retryHome, 'sessions', 'ws', options.sessionId)
            await mkdir(retryDirectory, { recursive: true })
            const invalid = [
              { type: 'assistant/message', seq: 0, data: { message: { content: [{ type: 'text', text: 'ordinary answer to the parent task' }] } } },
              { type: 'turn/end', seq: 1, data: { turn: 1 } },
            ]
            await writeFile(join(retryDirectory, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(invalid.map(JSON.stringify).join('\n') + '\n')))
            return {
              agent: {
                followup() {
                  followups += 1
                  if (followups !== 2) return
                  const valid = [
                    { type: 'tool/call', seq: 2, data: { callId: 'list', name: 'skill_manage', arguments: '{"action":"list"}' } },
                    { type: 'tool/result', seq: 3, data: { message: { toolCallId: 'list', isError: false, content: [] } } },
                    { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'RESULT: NO_CHANGE\nREASON: surveyed; no reusable signal' }] } } },
                    { type: 'turn/end', seq: 5, data: { turn: 2 } },
                  ]
                  void appendFile(join(retryDirectory, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(valid.map(JSON.stringify).join('\n') + '\n')))
                },
                dispose() {},
              },
              dispose: async () => {},
            }
          },
        }
      }
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      return undefined
    },
    logger: { warn() {}, info() {} },
  }
  const retryReceipt = await runAgentPass(retryCtx, {
    idPrefix: 'session-skill-review',
    instructions: 'review',
    reportPath: retryReport,
    cwd: retryHome,
    home: retryHome,
    waitMs: 6000,
    validate: (events, report) => parseReviewOutcome(events, { inheritedEventCount: 0, report }),
    retryInstructions: renderOutcomeRetry,
    maxAttempts: 2,
  })
  ok(followups === 2, 'one corrective followup is sent after an invalid outcome')
  ok(retryReceipt.outcome?.valid === true && retryReceipt.outcome.outcome === 'no-change', 'the retry can turn an invalid pass into a valid no-change')
  ok(!retryReceipt.report.includes('ordinary answer'), 'the stale first-attempt report is not delivered as the final result')

  console.log('transient seeded-agent construction failures are retried')
  const mountHome = join(scratch, 'mount-home')
  const mountRoot = join(scratch, 'mount-skills')
  const mountParent = 'session-mount-parent'
  await mkdir(join(mountHome, 'sessions', 'ws', mountParent), { recursive: true })
  await mkdir(mountRoot, { recursive: true })
  const mountSource = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'learn this' }] } },
    { type: 'turn/end', seq: 2, time: 3, data: { turn: 1 } },
  ]
  await writeFile(join(mountHome, 'sessions', 'ws', mountParent, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(mountSource.map(JSON.stringify).join('\n') + '\n')))
  let mountAttempts = 0
  const mountCtx = {
    get(key) {
      if (key === 'agentLoop') {
        return {
          createAgent: async (_owner, options) => {
            mountAttempts += 1
            if (mountAttempts < 3) throw new Error('transient seed mount failure')
            const dir = join(mountHome, 'sessions', 'ws', options.sessionId)
            await mkdir(dir, { recursive: true })
            const base = options.inheritedEventCount + 1
            const child = [
              { type: 'tool/call', seq: base, data: { callId: 'list', name: 'skill_manage', arguments: '{"action":"list"}' } },
              { type: 'tool/result', seq: base + 1, data: { message: { toolCallId: 'list', isError: false, content: [] } } },
              { type: 'assistant/message', seq: base + 2, data: { message: { content: [{ type: 'text', text: 'RESULT: NO_CHANGE\nREASON: surveyed; nothing reusable' }] } } },
              { type: 'turn/end', seq: base + 3, data: { turn: 1 } },
            ]
            await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(child.map(JSON.stringify).join('\n') + '\n')))
            return { agent: { followup() {}, dispose() {} }, dispose: async () => {} }
          },
        }
      }
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      if (key === 'workspaceRegistry') return { archiveSession: async () => {} }
      return undefined
    },
    logger: { warn() {}, info() {} },
  }
  const mounted = await runSessionReview(mountCtx, {
    root: mountRoot,
    home: mountHome,
    parentSessionId: mountParent,
    seedAttempts: 3,
    seedRetryDelayMs: 0,
    waitMs: 5000,
  })
  ok(mountAttempts === 3, 'two transient construction failures lead to a third attempt')
  ok(mounted.started === true && mounted.mode === 'seeded', 'the third construction attempt runs the seeded review')

  console.log('a pass that outlives its budget still delivers an unfinished record')
  const timeoutHome = join(scratch, 'timeout-home')
  const delivered = []
  const timeoutCtx = makeCtx(async (_owner, options) => {
    const directory = join(timeoutHome, 'sessions', 'ws', options.sessionId)
    await mkdir(directory, { recursive: true })
    const open = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'still working' }] } },
    ]
    await writeFile(
      join(directory, 'session.v4.jsonl.zstd'),
      zstdCompressSync(Buffer.from(open.map(JSON.stringify).join('\n') + '\n')),
    )
    return { agent: { id: options.sessionId, followup() {}, dispose() {} }, dispose: async () => {} }
  })
  await runAgentPass(timeoutCtx, {
    idPrefix: 'session-skill-review',
    instructions: 'review',
    reportPath: join(timeoutHome, 'report.md'),
    cwd: timeoutHome,
    home: timeoutHome,
    waitMs: 30,
    cleanupAfterMs: 60,
    pollMs: 30,
    onSettled: (info) => delivered.push(info),
  })
  await new Promise((resolve) => setTimeout(resolve, 500))
  ok(delivered.length === 1, 'the watcher delivers exactly once when it gives up')
  ok(delivered[0]?.finished === false && delivered[0]?.timedOut === true, 'the delivery is marked unfinished and timed out')
  ok(typeof delivered[0]?.sessionId === 'string', 'the delivery still names the child session for bookkeeping cleanup')

  console.log('the curator pass is restricted and accepts a spoken report')
  const curatorHome = join(scratch, 'curator-home')
  let curatorRestriction
  const curatorCtx = makeCtx(async (_owner, options) => {
    const directory = join(curatorHome, 'sessions', 'ws', options.sessionId)
    await mkdir(directory, { recursive: true })
    const child = [
      { type: 'assistant/message', seq: 0, data: { message: { content: [{ type: 'text', text: 'Curator report: nothing to change.' }] } } },
      { type: 'turn/end', seq: 1, data: { turn: 1 } },
    ]
    await writeFile(
      join(directory, 'session.v4.jsonl.zstd'),
      zstdCompressSync(Buffer.from(child.map(JSON.stringify).join('\n') + '\n')),
    )
    await options.setup?.({
      get: (key) => (key === 'tools' ? { restrict: (filter) => { curatorRestriction = filter.allow } } : undefined),
      logger: { warn() {} },
    })
    return { agent: { id: options.sessionId, followup() {}, dispose() {} }, dispose: async () => {} }
  })
  const curatorRoot = join(scratch, 'curator-root')
  const curatorReceipt = await runCurator(curatorCtx, {
    root: curatorRoot,
    cwd: curatorHome,
    home: curatorHome,
    findings: [],
    readOnly: true,
    waitMs: 3000,
  })
  ok(curatorRestriction?.join(',') === 'skill_manage', 'the curator fork is restricted to skill_manage')
  ok(curatorReceipt.finished === true && curatorReceipt.report.includes('nothing to change'), 'a spoken report is delivered without the write tool')

  console.log('the startup probe mounts a real seeded construction')
  const home = join(scratch, 'home')
  const sourceId = 'session-probe-source'
  await mkdir(join(home, 'sessions', 'ws', sourceId), { recursive: true })
  const records = [
    { type: 'session', version: 4, id: sourceId, createdAt: 1, cwd: scratch, isSeeded: false },
    { type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 3, data: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'turn/end', seq: 2, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const body = records.map((record) => JSON.stringify(record)).join('\n') + '\n'
  await writeFile(
    join(home, 'sessions', 'ws', sourceId, 'session.v4.jsonl.zstd'),
    zstdCompressSync(Buffer.from(body)),
  )

  let probed
  const probeCtx = {
    get(key) {
      if (key === 'agentLoop') {
        return {
          createAgent: async (_owner, options) => {
            probed = options
            return { agent: { id: options.sessionId, followup() {}, dispose() {} }, dispose: async () => {} }
          },
        }
      }
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      return undefined
    },
    logger: { warn() {}, info() {} },
  }
  const root = join(scratch, 'skills-root')
  const probe = await runSeedSelfTest(probeCtx, { home, root, cwd: scratch })
  ok(probe.ok === true, 'the probe reports a mounted seed')
  ok(Array.isArray(probed?.seed) && probed.seed.length === 4, 'the probe passes a contiguous seed plus its marker')
  ok(probed?.inheritedEventCount === 3, 'the probe passes the inherited cut')
  ok(probed?.meta?.isSeeded === true, 'the probe marks the session seeded')
  const written = JSON.parse(await readFile(join(root, '.curator', 'seed-selftest.json'), 'utf8'))
  ok(written.ok === true && written.inheritedEvents === 3, 'the probe result is on disk as evidence')
} finally {
  await rm(scratch, { recursive: true, force: true })
}

console.log(`\n${checks - failures}/${checks} checks passed`)
if (failures > 0) process.exitCode = 1
