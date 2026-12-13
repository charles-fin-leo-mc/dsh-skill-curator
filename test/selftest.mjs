/**
 * Self-test for the skill-manage write path.
 *
 * Run with `node test/selftest.mjs` (or `npm test`). Every case is a failure that was either
 * observed in the live library or reachable from it: a rewrite that deletes
 * frontmatter it does not model, a write that lands over a newer file, a restore
 * that prunes the snapshot it is about to read, and a create that overwrites.
 *
 * Nothing here touches `~/.dsh/skills`: every root is a fresh temp directory.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { zstdCompressSync } from 'node:zlib'

import { normalizeScalar, parseFrontmatter, rewriteDocument, lintSkill } from '../lib/skills.js'
import { bumpCleanUse, bumpFriction, bumpPatch, bumpUse, idleDays, isArchivableOrigin, isManagedOrigin, lifecycleState, pruneUsage, usageReport } from '../lib/usage.js'
import { archiveSkill, lifecyclePlan, listArchived, restoreArchivedSkill } from '../lib/lifecycle.js'
import {
  configureLedger,
  readLedger,
  recordBundleCreate,
  recordBundleRemoval,
  recordFileChange,
  revertLedgerEntry,
} from '../lib/ledger.js'
import { createFile, replaceFile, withWriteLock } from '../lib/fsatomic.js'
import { listSnapshots, restoreSnapshot, snapshotSkills } from '../lib/backup.js'
import { lastPassAt, recordDelivery, sumUsageEvents } from '../lib/curator.js'
import { buildDegradedReview, buildSessionSeed, estimateSeedTokens, extractTranscript, isPluginSessionId, lastCompactionSummary, lastModelSelection, passModelSelection, readSessionEvents, renderReviewPrompt, reviewReportPath, SEED_TOKEN_BUDGET, shouldStartReview } from '../lib/review.js'
import { buildDistilledReview, summarizeArguments } from '../lib/distill.js'
import { budgetStatus, spendBudget } from '../lib/budget.js'
import {
  applyPending,
  listPending,
  pendingDiff,
  pendingHead,
  pendingId,
  rejectPending,
  stageFileChange,
} from '../lib/pending.js'
import { catalogCost, diagnoseRecall } from '../lib/recall.js'
import { regressionRows } from '../lib/regression.js'
import { parseReviewOutcome } from '../lib/review-result.js'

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

function equals(actual, expected, label) {
  ok(actual === expected, `${label}${actual === expected ? '' : ` (got ${JSON.stringify(actual)})`}`)
}

const scratch = await mkdtemp(join(tmpdir(), 'skill-manage-selftest-'))

try {
  // ---------------------------------------------------------------- rewrite ----
  console.log('rewrite keeps frontmatter it does not model')
  const imported = [
    '---',
    'name: academic-citation',
    'description: "引用格式核对"',
    'argument-hint: "[check|format]"',
    'allowed-tools: Read, Edit, Write',
    'tags:',
    '  - academic',
    '  - citation',
    'disable-model-invocation: true',
    'metadata:',
    '  updated: 2026-01-01',
    '---',
    '',
    'old body',
    '',
  ].join('\n')

  const rewritten = rewriteDocument(imported, {
    name: 'academic-citation',
    description: 'new line: with a colon',
    body: 'new body',
    updated: '2026-11-25',
  })
  const back = parseFrontmatter(rewritten)
  equals(back?.name, 'academic-citation', 'name survives')
  equals(back?.description, 'new line: with a colon', 'description re-quoted and readable')
  ok(rewritten.includes('argument-hint: "[check|format]"'), 'argument-hint preserved')
  ok(rewritten.includes('allowed-tools: Read, Edit, Write'), 'allowed-tools preserved')
  ok(rewritten.includes('disable-model-invocation: true'), 'invocation switch preserved')
  ok(/ {2}- academic\n {2}- citation/.test(rewritten), 'list items preserved')
  ok(rewritten.includes('  updated: 2026-11-25'), 'metadata.updated refreshed')
  ok(rewritten.includes('new body') && !rewritten.includes('old body'), 'body replaced')
  equals(normalizeScalar(back?.description), 'new line: with a colon', 'read-back matches the input')

  console.log('rewrite replaces a folded scalar description')
  const folded = ['---', 'name: x-skill', 'description: >-', '  line one', '  line two', 'whenToUse: "when x"', '---', '', 'body', ''].join('\n')
  const flat = rewriteDocument(folded, { name: 'x-skill', description: 'one line now', body: 'b' })
  equals(parseFrontmatter(flat)?.description, 'one line now', 'folded scalar replaced by a readable scalar')
  ok(!flat.includes('line one'), 'folded continuation dropped')
  ok(flat.includes('whenToUse: "when x"'), 'untouched neighbour field preserved')

  console.log('frontmatter reads the block scalars a hand-written skill uses')
  equals(parseFrontmatter(folded)?.description, 'line one line two', '>- folds its lines into one value')
  equals(parseFrontmatter(folded)?.whenToUse, 'when x', 'the neighbour field still reads')
  const literal = ['---', 'name: x-skill', 'description: |', '  first line', '  second line', '---', '', 'body', ''].join('\n')
  equals(parseFrontmatter(literal)?.description, 'first line\nsecond line', '| keeps line breaks')
  const wrapped = ['---', 'name: x-skill', 'description: >', '  first paragraph', '', '  second paragraph', '---', '', 'body', ''].join('\n')
  equals(parseFrontmatter(wrapped)?.description, 'first paragraph\nsecond paragraph', 'a blank line stays a paragraph break')
  const continued = ['---', 'name: x-skill', 'description: starts here', '  and continues', '---', '', 'body', ''].join('\n')
  equals(parseFrontmatter(continued)?.description, 'starts here and continues', 'a plain scalar can wrap')
  equals(parseFrontmatter('---\nname: x-skill\ndescription: a: b\n---\n')?.description, undefined, 'a nested mapping is still not a description')
  equals(
    parseFrontmatter('---\nname: x-skill\ndescription: "a\n  folded quote"\n---\n')?.description,
    'a folded quote',
    'a quoted scalar can wrap',
  )

  // ------------------------------------------------------------- atomicity ----
  console.log('writes are atomic and refuse collisions')
  const root = join(scratch, 'root')
  await mkdir(root, { recursive: true })
  const file = join(root, 'one.md')

  await createFile(file, 'first')
  equals(await readFile(file, 'utf8'), 'first', 'createFile writes the content')

  let collided = false
  try {
    await createFile(file, 'second')
  } catch (error) {
    collided = error?.code === 'EEXIST'
  }
  ok(collided, 'createFile refuses an existing file with EEXIST')
  equals(await readFile(file, 'utf8'), 'first', 'the refused create did not overwrite')

  let stale = false
  try {
    await replaceFile(file, 'third', { expected: 'something else' })
  } catch (error) {
    stale = /changed on disk/u.test(String(error?.message ?? ''))
  }
  ok(stale, 'replaceFile refuses a write based on stale text')
  equals(await readFile(file, 'utf8'), 'first', 'the refused replace did not touch the file')

  await replaceFile(file, 'fourth', { expected: 'first' })
  equals(await readFile(file, 'utf8'), 'fourth', 'replaceFile writes when the expectation holds')

  const leftovers = (await readdir(root)).filter((name) => name.includes('.tmp-'))
  equals(leftovers.length, 0, 'no temporary files left behind')

  console.log('the writer lane serializes mutations')
  const order = []
  const first = withWriteLock(async () => {
    order.push('a:start')
    await new Promise((resolve) => setTimeout(resolve, 30))
    order.push('a:end')
  })
  const second = withWriteLock(async () => {
    order.push('b:start')
    order.push('b:end')
  })
  await Promise.all([first, second])
  equals(order.join(','), 'a:start,a:end,b:start,b:end', 'second task waits for the first')

  // --------------------------------------------------------------- rollback ----
  console.log('restore swaps the whole tree and survives pruning')
  const skills = join(scratch, 'skills')
  const bundle = async (name, body) => {
    await mkdir(join(skills, name), { recursive: true })
    await writeFile(join(skills, name, 'SKILL.md'), `---\nname: ${name}\ndescription: "${name} skill"\n---\n\n${body}\n`, 'utf8')
  }
  await bundle('alpha', 'a1')
  await bundle('beta', 'b1')

  const older = await snapshotSkills(skills, { keep: 20, reason: 'first' })
  await new Promise((resolve) => setTimeout(resolve, 5))

  await bundle('gamma', 'g1')
  await rm(join(skills, 'beta'), { recursive: true, force: true })
  await snapshotSkills(skills, { keep: 20, reason: 'second' })

  // Enough snapshots that a safety copy at keep=5 pushes the chosen one out of
  // the window. Before the fix that prune deleted the source of the restore.
  for (let pad = 0; pad < 4; pad += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    await snapshotSkills(skills, { keep: 20, reason: `pad-${pad}` })
  }

  const chosen = older.split(/[\\/]/u).pop()
  const restored = await restoreSnapshot(skills, { snapshot: chosen, keep: 5 })
  const names = (await readdir(skills, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort()
  equals(names.join(','), 'alpha,beta', 'the snapshot tree is back: beta returned, gamma is gone')
  equals(await readFile(join(skills, 'beta', 'SKILL.md'), 'utf8').then((text) => parseFrontmatter(text)?.name), 'beta', 'restored content is the snapshot content')
  equals(restored.restored, chosen, 'the requested snapshot is the one restored')  // The protected source may hold the count one above `keep`: removing it is the
  // failure being defended against, and the next pass prunes it once it is no
  // longer the restore source.
  const afterRestore = await listSnapshots(skills)
  ok(
    afterRestore.filter((name) => !name.startsWith('rollback-')).length <= 6,
    'the pre-existing pool stays within keep plus the protected source',
  )
  equals(
    afterRestore.filter((name) => name.startsWith('rollback-')).length,
    1,
    'the restore safety copy lands in its own pool instead of evicting the pool it restores',
  )
  const work = await readdir(join(skills, '.curator', 'work')).catch(() => [])
  equals(work.length, 0, 'staging and trash are cleaned up')

  console.log('snapshots are ordered by their timestamp, not by their pool prefix')
  const sortRoot = join(scratch, 'snapshot-sort')
  for (const name of [
    '2026-11-30T00-00-00-000Z-pre-session-review',
    'curator-2026-01-01T00-00-00-000Z-pre-curator',
    'rollback-2026-06-01T00-00-00-000Z-pre-rollback',
  ]) {
    await mkdir(join(sortRoot, '.curator', 'backups', name), { recursive: true })
  }
  const ordered = await listSnapshots(sortRoot)
  equals(
    ordered.join(','),
    'curator-2026-01-01T00-00-00-000Z-pre-curator,rollback-2026-06-01T00-00-00-000Z-pre-rollback,2026-11-30T00-00-00-000Z-pre-session-review',
    'pool prefixes do not outrank the real timestamps',
  )
  equals(ordered.at(-1), '2026-11-30T00-00-00-000Z-pre-session-review', 'the newest snapshot is the newest by time')

  // ------------------------------------------------------------------ log ----
  console.log('a pass records its marker, keeps 20 reports, and appends to the index')
  const logRoot = join(scratch, 'logroot')
  await mkdir(join(logRoot, '.curator'), { recursive: true })
  for (let index = 1; index <= 24; index += 1) {
    const day = String(index).padStart(2, '0')
    await writeFile(join(logRoot, '.curator', `report-2026-01-${day}T00-00-00-000Z.md`), 'x', 'utf8')
  }
  await recordDelivery(logRoot, {
    finished: true,
    readOnly: false,
    reportPath: join(logRoot, '.curator', 'report-2026-01-25T00-00-00-000Z.md'),
    snapshot: join(logRoot, '.curator', 'backups', '2026-01-01T00-00-00-000Z-pre-curator'),
  })
  const reports = (await readdir(join(logRoot, '.curator'))).filter((name) => name.startsWith('report-'))
  equals(reports.length, 20, 'old reports are pruned')
  ok(reports.includes('report-2026-01-24T00-00-00-000Z.md'), 'the newest report survives')
  const index = await readFile(join(logRoot, '.curator', 'INDEX.md'), 'utf8')
  ok(index.startsWith('# Curator passes'), 'the index is created once with a header')
  ok(index.includes('| edit | finished |'), 'the row records mode and outcome')
  ok((await lastPassAt(logRoot)) > 0, 'the pass marker is readable by the interval gate')

  await recordDelivery(logRoot, { finished: false, readOnly: true })
  const twice = await readFile(join(logRoot, '.curator', 'INDEX.md'), 'utf8')
  equals(twice.split('# Curator passes').length, 2, 'the second pass appends instead of rewriting the header')

  // ------------------------------------------------------- session review ----
  console.log('the session review trigger follows the tool-iteration cadence')
  ok(shouldStartReview({ enabled: true, interval: 15, iters: 15, sessionId: 's1' }), 'fires at the interval')
  ok(!shouldStartReview({ enabled: true, interval: 15, iters: 14, sessionId: 's1' }), 'does not fire below it')
  ok(!shouldStartReview({ enabled: false, interval: 15, iters: 99, sessionId: 's1' }), 'disabled wins over a full counter')
  ok(!shouldStartReview({ enabled: true, interval: 0, iters: 99, sessionId: 's1' }), 'interval 0 disables')
  ok(
    !shouldStartReview({ enabled: true, interval: 15, iters: 99, sessionId: 'session-skill-review-abc' }),
    'a review fork never reviews itself',
  )
  ok(isPluginSessionId('session-skill-curator-abc'), 'the curator fork is recognised')
  ok(!isPluginSessionId('session-user'), 'a user session is not a fork')
  ok(reviewReportPath('/tmp/skills').includes('session-review-'), 'the report path carries the pass prefix')

  console.log('the transcript keeps the tail and drops non-conversation events')
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'do the thing' }] } },
    {
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'reasoning', text: 'hidden thought' },
            { type: 'text', text: 'working on it' },
            { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{}' },
          ],
        },
      },
    },
    { type: 'tool/result', data: { message: { toolCallId: 'call_1234', content: [{ type: 'text', text: 'tool output' }] } } },
    { type: 'turn/end', data: { turn: 1 } },
  ]
  const transcript = extractTranscript(events)
  ok(transcript.includes('[user] do the thing'), 'user text is kept')
  ok(transcript.includes('[assistant] working on it'), 'assistant prose is kept')
  ok(transcript.includes('[assistant tool calls] pwsh'), 'tool names are kept')
  ok(!transcript.includes('hidden thought'), 'reasoning is dropped')
  ok(transcript.includes('[tool call_123]'), 'tool output is kept')
  ok(!transcript.includes('turn/start'), 'markers are dropped')

  const long = []
  for (let index = 0; index < 10; index += 1) {
    long.push({ type: 'user/message', data: { content: [{ type: 'text', text: `message ${index} ${'x'.repeat(100)}` }] } })
  }
  const bounded = extractTranscript(long, { maxMessages: 3 })
  ok(bounded.includes('message 9'), 'the newest message survives the budget')
  ok(!bounded.includes('message 1 '), 'older messages are dropped')

  const huge = [{ type: 'user/message', data: { content: [{ type: 'text', text: 'y'.repeat(3000) }] } }]
  ok(extractTranscript(huge).length < 2100, 'one huge message is clipped')

  console.log('the review prompt carries the anti-hoarding rules')
  const prompt = renderReviewPrompt(transcript, { root: '/tmp/skills' })
  ok(prompt.includes('read-before-write'), 'read-before-write is required')
  ok(prompt.includes('Do NOT capture'), 'the do-not-capture list is present')
  ok(prompt.includes('Nothing to save.'), 'the honest no-op is allowed')
  ok(prompt.includes('/tmp/skills'), 'the skills root is named')
  ok(prompt.includes('hidden thought') === false, 'reasoning never reaches the prompt')
  ok(renderReviewPrompt(transcript, { root: '/tmp/skills', dryRun: true }).includes('DRY RUN'), 'dry run is stated')

  // ----------------------------------------------------------------- seed ----
  console.log('a seed stops at the last closed turn and marks the inherited cut')
  const seedSource = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'assistant/message', seq: 2, time: 3, data: { message: { content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'turn/end', seq: 3, time: 4, data: { turn: 1 } },
    // An in-flight turn after the boundary must never be inherited, or the child
    // would start inside an open turn it cannot close.
    { type: 'turn/start', seq: 4, time: 5, data: { turn: 2 } },
  ]
  const built = buildSessionSeed(seedSource, { maxEvents: 100 })
  equals(built?.inheritedEventCount, 4, 'the inherited prefix ends at the closed turn')
  equals(built?.seed.length, 5, 'prefix plus one end-seed marker')
  equals(built?.seed.at(-1)?.type, 'session/end-seed', 'the inherited cut is explicit')
  equals(built?.seed.at(-1)?.seq, 4, 'the marker continues the source seqs')
  equals(built?.seed.filter((event) => event.type === 'turn/start').length, 1, 'the open turn is not inherited')
  equals(buildSessionSeed([{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }], { maxEvents: 10 }), undefined, 'an open tail yields no seed')
  equals(buildSessionSeed(seedSource, { maxEvents: 3 }), undefined, 'a prefix over event budget yields no seed')
  equals(buildSessionSeed(seedSource, { maxEvents: 0 })?.inheritedEventCount, 4, 'event budget 0 leaves the full prefix available')
  equals(buildSessionSeed(seedSource, { maxEvents: 0, maxInputTokens: 1 }), undefined, 'the token budget still bounds an unlimited-event seed')
  equals(SEED_TOKEN_BUDGET, 800_000, 'the seed budget is 800k estimated tokens')
  console.log('the budget prices the prompt the provider actually charged, not log bytes')
  equals(
    estimateSeedTokens([{ type: 'assistant/message', data: { usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 50 } } }]),
    10_000,
    'the newest usage record is the prompt size (cached + fresh)',
  )
  equals(
    estimateSeedTokens([
      { type: 'assistant/message', data: { usage: { inputTokens: 1, cacheReadTokens: 2 } } },
      { type: 'assistant/message', data: { usage: { inputTokens: 100, cacheReadTokens: 900 } } },
    ]),
    1_000,
    'the newest usage wins over older ones',
  )
  const streamHeavy = [{
    type: 'assistant/message',
    data: {
      message: { content: [{ type: 'text', text: 'hi' }] },
      stream: [{ type: 'text-chunks', texts: ['y'.repeat(40_000)] }],
    },
  }]
  ok(estimateSeedTokens(streamHeavy) < 100, 'stream chunks never count toward the prompt')
  ok(
    estimateSeedTokens([{ type: 'user/message', data: { content: [{ type: 'text', text: 'x'.repeat(4_000) }] } }]) > 500,
    'a log without usage still prices its visible messages',
  )
  const pricedPrefix = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'assistant/message', seq: 2, time: 3, data: { message: { content: [] }, usage: { inputTokens: 1_000, cacheReadTokens: 899_000 } } },
    { type: 'turn/end', seq: 3, time: 4, data: { turn: 1 } },
  ]
  equals(buildSessionSeed(pricedPrefix), undefined, 'a real prompt past the budget yields no seed')
  equals(buildSessionSeed(pricedPrefix, { maxInputTokens: 1_000_000 })?.inheritedEventCount, 4, 'raising the budget admits the same prefix')
  const heavy = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'z'.repeat(4_000_000) }] } },
    { type: 'turn/end', seq: 2, time: 3, data: { turn: 1 } },
  ]
  equals(buildSessionSeed(heavy), undefined, 'a closed prefix past the 800k budget yields no seed')

  console.log('over-budget sessions degrade instead of vanishing')
  const compacted = [
    { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'early request' }] } },
    {
      type: 'user/message',
      seq: 1,
      data: { source: { kind: 'compact-checkpoint', compactionId: 'c1' }, content: [{ type: 'text', text: 'The user asked for X and Y.' }] },
    },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'after compaction' }] } } },
    { type: 'turn/end', seq: 3, data: { turn: 2 } },
  ]
  equals(lastCompactionSummary(compacted), 'The user asked for X and Y.', 'the newest checkpoint supplies the summary')
  const degradedReview = buildDegradedReview(compacted, { maxMessages: 10 })
  equals(degradedReview?.summaryUsed, true, 'the degrade records that a summary replaced the head')
  ok(degradedReview.transcript.includes('The user asked for X and Y.'), 'the compaction summary is in the transcript')
  ok(degradedReview.transcript.includes('after compaction'), 'post-compaction messages are replayed raw')
  ok(!degradedReview.transcript.includes('early request'), 'pre-compaction turns are not replayed twice')
  equals(buildDegradedReview([{ type: 'turn/start', seq: 0, data: { turn: 1 } }]), undefined, 'a log with no conversation degrades to nothing')
  equals(buildDegradedReview([]), undefined, 'an empty log degrades to nothing')
  // A checkpoint with no readable text cannot stand in for the history it
  // replaced, so the head stays instead of being dropped without a summary.
  const unreadableCheckpoint = [
    { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'early request' }] } },
    { type: 'user/message', seq: 1, data: { source: { kind: 'compact-checkpoint', compactionId: 'c2' }, content: [] } },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'later' }] } } },
  ]
  const unreadable = buildDegradedReview(unreadableCheckpoint, { maxMessages: 10 })
  equals(unreadable?.summaryUsed, false, 'an unreadable checkpoint is not treated as a summary')
  ok(unreadable.transcript.includes('early request'), 'an unreadable checkpoint keeps the head instead of dropping it')

  console.log('the review fork asks the provider for the parent route')
  equals(
    lastModelSelection([
      { type: 'model/selection', seq: 0, data: { provider: 'p', model: 'm1' } },
      { type: 'model/selection', seq: 1, data: { provider: 'p', model: 'm2' } },
    ])?.model,
    'm2',
    'the newest selection wins',
  )
  equals(lastModelSelection([{ type: 'user/message', seq: 0, data: {} }]), undefined, 'a log without a selection yields none')

  console.log('an unconfigured auxiliary model means "follow the session"')
  const parentRoute = { provider: 'kkai', model: 'gemini-4-neon-high' }
  equals(
    passModelSelection({ seeded: false, parentSelection: parentRoute })?.model,
    'gemini-4-neon-high',
    'a distilled pass follows the parent selection when no aux model is set',
  )
  equals(
    passModelSelection({ seeded: false, auxModel: null, parentSelection: parentRoute })?.model,
    'gemini-4-neon-high',
    'an explicit null aux model is the same as unset',
  )
  equals(
    passModelSelection({ seeded: false, auxModel: { provider: 'p', model: 'cheap' }, parentSelection: parentRoute })?.model,
    'cheap',
    'an explicit aux model overrides the session route',
  )
  equals(
    passModelSelection({ seeded: true, auxModel: { provider: 'p', model: 'cheap' }, parentSelection: parentRoute })?.model,
    'gemini-4-neon-high',
    'a seeded pass keeps the parent route even when an aux model is configured',
  )
  equals(passModelSelection({ seeded: false }), undefined, 'no selection from either source stays undefined')

  console.log('the seeded prompt does not pretend to be a transcript')
  const seededPrompt = renderReviewPrompt('', { root: '/tmp/skills', seeded: true })
  ok(seededPrompt.includes('inherited in full'), 'the seeded prompt names the inherited history')
  ok(!seededPrompt.includes('Conversation:'), 'the seeded prompt offers no text transcript')
  ok(seededPrompt.includes('CONTEXT: SEEDED_FULL'), 'the seeded prompt declares full context')
  ok(renderReviewPrompt(transcript, { root: '/tmp/skills' }).includes('Conversation (bounded transcript fallback):'), 'the transcript prompt still carries the text')
  ok(renderReviewPrompt(transcript, { root: '/tmp/skills' }).includes('CONTEXT: TRANSCRIPT_BOUNDED'), 'the transcript prompt declares its context gap')

  // ----------------------------------------------------------- session log ----
  console.log('the session header record is not an event')
  const home = join(scratch, 'home')
  const sid = 'session-header-test'
  await mkdir(join(home, 'sessions', 'ws', sid), { recursive: true })
  const header = { type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp', isSeeded: false }
  const logEvents = [
    { type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 3, data: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'turn/end', seq: 2, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const body = [header, ...logEvents].map((record) => JSON.stringify(record)).join('\n') + '\n'
  await writeFile(join(home, 'sessions', 'ws', sid, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(body)))
  const parsed = await readSessionEvents(home, sid)
  equals(parsed.length, 3, 'the header record is dropped')
  equals(parsed[0]?.seq, 0, 'the first real event is seq 0')
  ok(parsed.every((event, index) => event.seq === index), 'seqs stay contiguous from zero')
  const headerSeed = buildSessionSeed(parsed, { maxEvents: 100 })
  equals(headerSeed?.inheritedEventCount, 3, 'the seed satisfies the constructor contiguity rule')
  equals(headerSeed?.seed.at(-1)?.seq, 3, 'the marker continues the real seqs')

  // --------------------------------------------------------- review outcome ----
  console.log('review completion requires real skill actions or an explicit surveyed no-change')
  const outcomeEvents = [
    { type: 'tool/call', seq: 0, data: { callId: 'old', name: 'skill_manage', arguments: '{"action":"patch","name":"old"}' } },
    { type: 'tool/result', seq: 1, data: { message: { toolCallId: 'old', isError: false, content: [] } } },
    { type: 'tool/call', seq: 2, data: { callId: 'list', name: 'skill_manage', arguments: '{"action":"list"}' } },
    { type: 'tool/result', seq: 3, data: { message: { toolCallId: 'list', isError: false, content: [] } } },
  ]
  const noChange = parseReviewOutcome(outcomeEvents, { inheritedEventCount: 1, report: 'RESULT: NO_CHANGE\nREASON: nothing reusable' })
  ok(noChange.valid === true && noChange.outcome === 'no-change', 'a surveyed explicit no-change is valid')
  ok(noChange.actions.length === 0, 'inherited parent mutations are not counted as child actions')
  const proseOnly = parseReviewOutcome(outcomeEvents, { inheritedEventCount: 1, report: '451 was transient.' })
  ok(proseOnly.valid === false && proseOnly.outcome === 'invalid', 'ordinary prose cannot masquerade as a completed review')
  const changedEvents = [
    ...outcomeEvents,
    { type: 'tool/call', seq: 4, data: { callId: 'patch', name: 'skill_manage', arguments: '{"action":"patch","name":"demo"}' } },
    { type: 'tool/result', seq: 5, data: { message: { toolCallId: 'patch', isError: false, content: [] } } },
  ]
  const changed = parseReviewOutcome(changedEvents, { inheritedEventCount: 1, report: 'updated demo' })
  ok(changed.valid === true && changed.outcome === 'changed' && changed.actions.length === 1, 'a successful child mutation is valid without prose markers')
  const contradiction = parseReviewOutcome(changedEvents, { inheritedEventCount: 1, report: 'RESULT: NO_CHANGE\nREASON: none' })
  ok(contradiction.valid === false, 'NO_CHANGE contradicts a real mutation')
  const dryRun = parseReviewOutcome(outcomeEvents, { inheritedEventCount: 1, report: 'RESULT: DRY_RUN\nREASON: proposal only', dryRun: true })
  ok(dryRun.valid === true && dryRun.outcome === 'dry-run', 'dry-run accepts an explicit surveyed proposal decision')

  // ------------------------------------------------------------- telemetry ----
  console.log('a create is a write, not a patch — the maintenance signal survives')
  const fresh = {}
  bumpPatch(fresh, 'demo', 1_000, true, { origin: 'agent-chat' })
  const record = fresh.demo
  equals(record.patch_count, 0, 'create does not increment patch_count')
  equals(record.write_count, 1, 'create still counts as a write')
  equals(record.origin, 'agent-chat', 'create records provenance')
  bumpUse(fresh, 'demo', 2_000)
  const loadedReport = usageReport(['demo'], fresh, { limit: 5 })
  ok(
    loadedReport.some((line) => line.startsWith('Loaded but never patched')),
    'a created-then-loaded skill is visible as never patched',
  )
  bumpPatch(fresh, 'demo', 3_000)
  equals(record.patch_count, 1, 'a later edit is a patch')
  ok(
    !usageReport(['demo'], fresh, { limit: 5 }).some((line) => line.startsWith('Loaded but never patched')),
    'the signal clears once the skill is actually patched',
  )
  const churnProbe = { demo: { use_count: 1, patch_count: 20 } }
  ok(
    usageReport(['demo'], churnProbe, { limit: 5 }).some((line) => line.includes('High churn, low use')),
    'high churn with low use is called out',
  )

  console.log('a create-only skill is written-but-never-loaded, not untouched')
  const createdOnly = {}
  bumpPatch(createdOnly, 'new-only', 1_000, true, { origin: 'agent-chat' })
  const createdReport = usageReport(['new-only'], createdOnly, { limit: 5 })
  ok(
    createdReport.some((line) => line.startsWith('Written but never loaded')),
    'create without a load is reported as written but never loaded',
  )
  ok(
    !createdReport.some((line) => line.startsWith('Never loaded, never edited')),
    'create without a load is not reported as untouched',
  )

  // ------------------------------------------------------------- lifecycle ----
  console.log('the lifecycle marks idle skills and archives only agent-created ones')
  const day = 86_400_000
  const now = 2_000 * day
  const ago = (days) => new Date(now - days * day).toISOString()
  const lifecycleUsage = {
    idle: { use_count: 3, patch_count: 0, origin: 'agent-chat', created_at: ago(60), last_used_at: ago(40) },
    fresh: { use_count: 1, patch_count: 0, origin: 'agent-chat', created_at: ago(2), last_used_at: ago(1) },
    handwritten: { use_count: 9, patch_count: 2, created_at: ago(200), last_used_at: ago(120) },
    pinned: { use_count: 2, patch_count: 0, origin: 'agent-chat', pinned: true, created_at: ago(90), last_used_at: ago(80) },
    newborn: { use_count: 0, patch_count: 0, origin: 'agent-chat', created_at: ago(3), last_used_at: null },
    legacy: { use_count: 1, patch_count: 1, origin: 'agent-managed', created_at: ago(60), last_used_at: ago(40) },
  }
  const plan = lifecyclePlan(Object.keys(lifecycleUsage), lifecycleUsage, {
    now,
    staleDays: 14,
    archiveDays: 30,
    graceDays: 7,
  })
  equals(
    plan.candidates.map((row) => row.name).sort().join(','),
    'idle,legacy',
    'idle agent-created and legacy-managed skills are both candidates',
  )
  ok(plan.rows.find((row) => row.name === 'fresh')?.state === 'active', 'recent activity is active')
  ok(plan.rows.find((row) => row.name === 'idle')?.state === 'stale', '40 idle days is stale')
  ok(plan.graceSkipped.includes('newborn'), 'a brand-new skill gets a grace window')
  equals(lifecycleState({ archived_at: ago(1) }, { now, staleDays: 14, archiveDays: 30 }), 'archived', 'an archived record stays archived')

  const lifeRoot = join(scratch, 'liferoot')
  await mkdir(join(lifeRoot, 'sleepy'), { recursive: true })
  await writeFile(join(lifeRoot, 'sleepy', 'SKILL.md'), '---\nname: sleepy\ndescription: "d"\n---\n\nbody\n', 'utf8')
  await archiveSkill(lifeRoot, 'sleepy')
  ok((await listArchived(lifeRoot)).includes('sleepy'), 'archiving moves the bundle out of the discovered root')
  ok(!(await readdir(lifeRoot)).includes('sleepy'), 'the live root no longer carries it')
  await restoreArchivedSkill(lifeRoot, 'sleepy')
  ok((await readdir(lifeRoot)).includes('sleepy'), 'restore brings it back')
  let restoreClash = ''
  await archiveSkill(lifeRoot, 'sleepy')
  await mkdir(join(lifeRoot, 'sleepy'), { recursive: true })
  await writeFile(join(lifeRoot, 'sleepy', 'SKILL.md'), 'x', 'utf8')
  try {
    await restoreArchivedSkill(lifeRoot, 'sleepy')
  } catch (error) {
    restoreClash = String(error?.message ?? error)
  }
  ok(/already exists/u.test(restoreClash), 'a restore never overwrites a live copy')

  // ---------------------------------------------------------------- ledger ----
  console.log('the ledger undoes one change without touching the others')
  const ledgerRoot = join(scratch, 'ledgerroot')
  await mkdir(join(ledgerRoot, 'demo'), { recursive: true })
  const ledgerFile = join(ledgerRoot, 'demo', 'SKILL.md')
  await writeFile(ledgerFile, 'v1', 'utf8')
  const fileEntry = await recordFileChange(
    ledgerRoot,
    { actor: 'agent', action: 'patch', skill: 'demo', file: ledgerFile },
    'v1',
    'v2',
  )
  await writeFile(ledgerFile, 'v2', 'utf8')
  await revertLedgerEntry(ledgerRoot, fileEntry)
  equals(await readFile(ledgerFile, 'utf8'), 'v1', 'a file change reverts to its prior bytes')
  let secondRevert = ''
  try {
    await revertLedgerEntry(ledgerRoot, fileEntry)
  } catch (error) {
    secondRevert = String(error?.message ?? error)
  }
  ok(/already reverted/u.test(secondRevert), 'the same entry cannot be undone twice')
  equals(
    (await readLedger(ledgerRoot)).filter((entry) => entry.kind === 'rollback' && entry.revertOf === fileEntry).length,
    1,
    'a refused second undo does not append another rollback row',
  )

  await mkdir(join(ledgerRoot, 'born'), { recursive: true })
  await writeFile(join(ledgerRoot, 'born', 'SKILL.md'), 'new', 'utf8')
  const createEntry = await recordBundleCreate(ledgerRoot, { actor: 'agent', action: 'create', skill: 'born' })
  await revertLedgerEntry(ledgerRoot, createEntry)
  ok(!(await readdir(ledgerRoot)).includes('born'), 'reverting a create removes the live bundle')

  await mkdir(join(ledgerRoot, 'gone'), { recursive: true })
  await writeFile(join(ledgerRoot, 'gone', 'SKILL.md'), 'keep me', 'utf8')
  const deleteEntry = await recordBundleRemoval(ledgerRoot, {
    actor: 'agent',
    action: 'delete',
    skill: 'gone',
    directory: join(ledgerRoot, 'gone'),
  })
  await rm(join(ledgerRoot, 'gone'), { recursive: true, force: true })
  await revertLedgerEntry(ledgerRoot, deleteEntry)
  equals(await readFile(join(ledgerRoot, 'gone', 'SKILL.md'), 'utf8'), 'keep me', 'a deleted bundle comes back whole')

  console.log('a deleted bundle reverts to its real directory name')
  await mkdir(join(ledgerRoot, 'real-dir'), { recursive: true })
  await writeFile(join(ledgerRoot, 'real-dir', 'SKILL.md'), '---\nname: other-name\ndescription: "d"\n---\n\nbody\n', 'utf8')
  const renamedEntry = await recordBundleRemoval(ledgerRoot, {
    actor: 'agent',
    action: 'delete',
    skill: 'other-name',
    directory: join(ledgerRoot, 'real-dir'),
  })
  await rm(join(ledgerRoot, 'real-dir'), { recursive: true, force: true })
  await revertLedgerEntry(ledgerRoot, renamedEntry)
  ok((await readdir(ledgerRoot)).includes('real-dir'), 'the directory name is restored, not the frontmatter name')
  ok(!(await readdir(ledgerRoot)).includes('other-name'), 'revert does not invent a directory from the skill name')

  console.log('the ledger trims itself and collects unreferenced blobs')
  configureLedger({ maxBytes: 4_000 })
  const gcRoot = join(scratch, 'ledger-gc')
  await mkdir(join(gcRoot, 'demo'), { recursive: true })
  const gcFile = join(gcRoot, 'demo', 'SKILL.md')
  for (let index = 0; index < 40; index += 1) {
    const before = `${'a'.repeat(200)}-${index}`
    const after = `${'b'.repeat(200)}-${index}`
    await recordFileChange(gcRoot, { actor: 'agent', action: 'patch', skill: 'demo', file: gcFile }, before, after)
  }
  const gcEntries = await readLedger(gcRoot)
  ok(gcEntries.length > 0 && gcEntries.length < 40, 'old entries are trimmed from the head')
  ok(
    (await readFile(join(gcRoot, '.curator', 'ledger', 'ledger.jsonl'), 'utf8')).length <= 4_000,
    'the ledger file stays under the configured cap',
  )
  ok(gcEntries.at(-1)?.after?.blob !== undefined, 'the newest entry keeps the blob it references')
  const remainingBlobs = await readdir(join(gcRoot, '.curator', 'ledger', 'blobs'))
  ok(remainingBlobs.length <= gcEntries.length * 2, 'blobs no surviving entry references are removed')
  configureLedger({ maxBytes: 5 * 1024 * 1024 })

  console.log('reference sprawl is measured, not assumed')
  ok(
    lintSkill({ description: 'x', body: 'body', references: 61 }).some((finding) => finding.includes('supporting files')),
    'a package past the sprawl threshold is flagged',
  )

  console.log('the review prompt is calibrated, not an urgency trap')
  ok(!prompt.includes('Be ACTIVE'), 'the old "most sessions must change something" pressure is gone')
  ok(prompt.includes('healthy and common outcome'), 'no-change is stated as healthy')
  ok(prompt.includes('High churn') === false, 'churn guidance stays in curator findings, not the review prompt')
  ok(prompt.includes('Not a skill signal'), 'global preferences are excluded from skill signals')
  const projectPrompt = renderReviewPrompt('x', { root: '/u/skills', projectRoot: '/repo/.dsh/skills' })
  ok(projectPrompt.includes('Project skills root'), 'the review prompt names the project root')
  ok(projectPrompt.includes('scope: project'), 'the review prompt states the user/project scope rule')

  console.log('provenance policy keeps adopted as a real state and retires only agent-managed')
  ok(isManagedOrigin({ origin: 'agent-chat' }), 'an agent-created skill is managed')
  ok(isArchivableOrigin({ origin: 'agent-chat' }), 'an agent-created skill follows the lifecycle')
  ok(isManagedOrigin({ origin: 'adopted' }), 'an adopted skill is managed')
  ok(isArchivableOrigin({ origin: 'adopted' }), 'an adopted skill follows the lifecycle')
  ok(isManagedOrigin({ origin: 'agent-managed' }), 'a legacy auto-managed row still reads as managed until rewritten')
  ok(!isManagedOrigin({ origin: 'user' }), 'an explicit user-owned skill is not managed')
  ok(!isArchivableOrigin({ origin: 'user' }), 'an explicit user-owned skill is never auto-archived')
  ok(!isManagedOrigin({}), 'an un-migrated record is still external until reconciliation')

  console.log('outcome signals separate "loaded" from "worked"')
  const signal = {}
  bumpPatch(signal, 'demo', 1_000, true, { origin: 'agent-chat' })
  bumpUse(signal, 'demo', 2_000)
  bumpFriction(signal, 'demo', 3_000)
  equals(signal.demo.friction_uses, 1, 'an edit right after a load counts as friction')
  bumpCleanUse(signal, 'demo', 4_000)
  equals(signal.demo.clean_uses, 1, 'a session that ends without an edit counts as a clean load')
  ok(
    usageReport(['demo'], signal, { limit: 5 }).some((line) => line.startsWith('Friction')),
    'the report names friction instead of only counting loads',
  )
  // A fresh automatic edit resets the "since the last auto-patch" counter.
  bumpPatch(signal, 'demo', 5_000)
  bumpPatch(signal, 'demo', 6_000, false, { actor: 'review' })
  equals(signal.demo.friction_since_auto_patch, 0, 'an automatic edit resets the regression counter')
  bumpFriction(signal, 'demo', 7_000)
  bumpFriction(signal, 'demo', 8_000)
  const regression = regressionRows(
    ['demo'],
    signal,
    [
      { id: 'old', at: new Date(1_000).toISOString(), actor: 'review', action: 'patch', skill: 'demo', kind: 'file' },
      { id: 'auto-1', at: new Date(6_000).toISOString(), actor: 'review', action: 'patch', skill: 'demo', kind: 'file' },
    ],
    { minimum: 2 },
  )
  equals(regression.length, 1, 'repeated friction after an automatic edit is a regression')
  equals(regression[0].entryId, 'auto-1', 'the alert names the exact ledger entry to roll back')

  console.log('idleness ignores what a background pass did to the file')
  const IDLE_DAY = 86_400_000
  const lastUse = Date.parse('2026-01-01T00:00:00.000Z')
  const autoAt = Date.parse('2026-02-01T00:00:00.000Z')
  const idle = {}
  bumpUse(idle, 'never-used', lastUse)
  bumpPatch(idle, 'never-used', autoAt, false, { actor: 'review' })
  equals(
    idleDays(idle['never-used'], autoAt + 9 * IDLE_DAY),
    40,
    'an automatic patch leaves the idle clock on the last real use',
  )
  bumpPatch(idle, 'never-used', autoAt + 8 * day, false, { actor: 'agent' })
  equals(idleDays(idle['never-used'], autoAt + 9 * IDLE_DAY), 1, 'a foreground edit is real activity again')
  const legacy = {
    created_at: '2026-01-01T00:00:00.000Z',
    last_patched_at: '2026-02-01T00:00:00.000Z',
    last_auto_patch_at: '2026-02-01T00:00:00.000Z',
  }
  equals(idleDays(legacy, autoAt + 9 * IDLE_DAY), 40, 'a legacy automatic patch is not read as activity')

  console.log('seeded usage stops at the inherited boundary')
  const usageLines = [
    ...[0, 1, 2].map((seq) =>
      JSON.stringify({
        type: 'assistant/message',
        seq,
        data: { usage: { inputTokens: 1_000, cacheReadTokens: 500, cacheWriteTokens: 0, outputTokens: 10 } },
      }),
    ),
    JSON.stringify({ type: 'assistant/message', seq: 3, data: { usage: { inputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 3, outputTokens: 2 } } }),
    JSON.stringify({ type: 'assistant/message', seq: 4, data: { usage: { inputTokens: 9, cacheReadTokens: 4, cacheWriteTokens: 0, outputTokens: 1 } } }),
  ]
  const own = sumUsageEvents(usageLines, 2)
  equals(own.requests, 2, 'only the child-authored requests are counted')
  equals(own.inputTokens, 16, 'the inherited prefix is not charged to the pass')
  equals(own.cacheReadTokens, 4, 'the child cache read is the one that counts')
  equals(own.firstRequest.inputTokens, 7, 'the first request describes the child, not the parent')
  const all = sumUsageEvents(usageLines)
  equals(all.requests, 5, 'an unseeded pass counts every request in its own log')
  equals(all.firstRequest.inputTokens, 1_000, 'without a boundary the first request is the log first')

  console.log('a distilled review keeps the signals, the recovery command, and a short proof')
  const distillEvents = [
    { type: 'session/end-seed', seq: 0, data: {} },
    { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'fix the build' }] } },
    {
      type: 'assistant/message',
      seq: 2,
      data: { message: { content: [{ type: 'text', text: 'I will inspect the file' }] } },
    },
    { type: 'tool/call', seq: 3, data: { callId: 'c1', name: 'read', arguments: '{"file_path":"src/app.js","limit":900}' } },
    {
      type: 'tool/result',
      seq: 4,
      data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'SECRET_BODY'.repeat(500) }] } },
    },
    { type: 'tool/call', seq: 5, data: { callId: 'c2', name: 'pwsh', arguments: '{"command":"npm run build"}' } },
    {
      type: 'tool/result',
      seq: 6,
      data: {
        error: { name: 'Error', code: 'E_BUILD', reason: 'tsc found 3 errors' },
        message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'tsc output' }] },
      },
    },
    {
      type: 'tool/call',
      seq: 7,
      data: { callId: 'c3', name: 'pwsh', arguments: JSON.stringify({ command: 'npm ci\nnpm run build --silent' }) },
    },
    {
      type: 'tool/result',
      seq: 8,
      data: { message: { toolCallId: 'c3', content: [{ type: 'text', text: 'build ok: 3 files' }] } },
    },
    {
      type: 'assistant/message',
      seq: 9,
      data: { message: { content: [{ type: 'text', text: 'Fixed the missing import; build passes.' }] } },
    },
  ]
  const digest = buildDistilledReview(distillEvents, { maxChars: 20_000 })
  ok(digest.transcript.includes('[user] fix the build'), 'the distilled digest keeps the user request')
  ok(digest.transcript.includes('src/app.js'), 'a tool call keeps the target argument it touched')
  ok(digest.transcript.includes('tsc found 3 errors'), 'tool errors are kept with their reason')
  ok(
    digest.transcript.includes('npm ci') && digest.transcript.includes('npm run build --silent'),
    'the recovery call keeps its whole multi-line command, not just line one',
  )
  ok(digest.transcript.includes('build ok: 3 files'), 'the recovery call quotes a short success excerpt')
  ok(
    (digest.transcript.match(/SECRET_BODY/g) ?? []).length <= 30,
    'a successful output is quoted briefly instead of copied whole',
  )
  ok(digest.transcript.includes('Fixed the missing import'), 'the final conclusion survives the budget')
  equals(digest.errors, 1, 'the digest counts the error it kept')
  equals(summarizeArguments('skill_manage', '{"action":"patch","name":"demo"}'), 'patch demo', 'skill_manage arguments reduce to the target')
  equals(
    summarizeArguments('pwsh', JSON.stringify({ command: 'npm ci\nnpm run build' })),
    'npm ci',
    'an ordinary call keeps only the first command line',
  )
  equals(
    summarizeArguments('pwsh', JSON.stringify({ command: 'npm ci\nnpm run build' }), { rich: true }),
    'npm ci\nnpm run build',
    'a rich call keeps the whole script',
  )

  console.log('the daily token fuse stops background passes')
  const budgetRoot = join(scratch, 'budget-root')
  await mkdir(budgetRoot, { recursive: true })
  const budgetDay = Date.UTC(2026, 0, 2, 12)
  const budgetFirst = await budgetStatus(budgetRoot, { limit: 100, now: budgetDay })
  ok(budgetFirst.ok === true && budgetFirst.used === 0, 'a fresh day starts empty')
  await spendBudget(budgetRoot, { tokens: 60, kind: 'review', limit: 100, now: budgetDay })
  const afterOne = await budgetStatus(budgetRoot, { limit: 100, now: budgetDay })
  equals(afterOne.used, 60, 'a settled pass bills its usage')
  await spendBudget(budgetRoot, { tokens: 50, kind: 'curator', limit: 100, now: budgetDay })
  const exhausted = await budgetStatus(budgetRoot, { limit: 100, now: budgetDay })
  ok(exhausted.ok === false && exhausted.used === 110, 'the fuse closes once the day is over budget')
  const tomorrow = await budgetStatus(budgetRoot, { limit: 100, now: budgetDay + 86_400_000 })
  ok(tomorrow.ok === true && tomorrow.used === 0, 'the fuse resets on the next UTC day')

  console.log('a protected background edit is staged, then compare-and-swap approved')
  const pendingRoot = join(scratch, 'pending-root')
  await mkdir(join(pendingRoot, 'human-skill'), { recursive: true })
  const pendingFile = join(pendingRoot, 'human-skill', 'SKILL.md')
  await writeFile(pendingFile, 'v1', 'utf8')
  const staged = await stageFileChange(pendingRoot, {
    actor: 'review',
    action: 'patch',
    skill: 'human-skill',
    file: pendingFile,
    before: 'v1',
    after: 'v2',
    tier: 'user-authored',
    reason: 'test patch',
    scope: 'user',
  })
  equals((await readFile(pendingFile, 'utf8')), 'v1', 'staging does not touch the live file')
  equals((await listPending(pendingRoot)).length, 1, 'the proposal is listed')
  const applied = await applyPending(pendingRoot, staged.id, { approvedBy: 'panel' })
  equals(applied.record.skill, 'human-skill', 'approval applies the staged record')
  equals((await readFile(pendingFile, 'utf8')), 'v2', 'approval writes the proposed bytes')
  ok((await listPending(pendingRoot)).length === 0, 'an applied proposal leaves the queue')
  const stagedSecond = await stageFileChange(pendingRoot, {
    actor: 'review',
    action: 'patch',
    skill: 'human-skill',
    file: pendingFile,
    before: 'v2',
    after: 'v3',
    tier: 'user-authored',
  })
  await writeFile(pendingFile, 'newer', 'utf8')
  let conflict = ''
  try {
    await applyPending(pendingRoot, stagedSecond.id)
  } catch (error) {
    conflict = String(error?.message ?? error)
  }
  ok(/changed while this proposal waited/u.test(conflict), 'a stale approval is refused instead of overwriting')
  await rejectPending(pendingRoot, stagedSecond.id)
  equals((await readFile(pendingFile, 'utf8')), 'newer', 'rejection leaves the live file alone')
  ok((await listPending(pendingRoot)).length === 0, 'a rejected proposal leaves the queue')

  console.log('a staged patch is replayed when its exact before-state is gone')
  const replayRoot = join(scratch, 'replay-root')
  await mkdir(join(replayRoot, 'skill'), { recursive: true })
  const replayFile = join(replayRoot, 'skill', 'SKILL.md')
  const replayV1 = 'line one\nline two\nline three\n'
  await writeFile(replayFile, replayV1, 'utf8')
  // Two proposals from the same pass, both written against replayV1, exactly
  // what the queue produces when nothing is live yet.
  const replayFirst = await stageFileChange(replayRoot, {
    actor: 'review',
    action: 'patch',
    skill: 'skill',
    file: replayFile,
    before: replayV1,
    after: replayV1.replace('line one', 'LINE ONE'),
    patch: { oldString: 'line one', newString: 'LINE ONE' },
    tier: 'user-authored',
  })
  const replaySecond = await stageFileChange(replayRoot, {
    actor: 'review',
    action: 'patch',
    skill: 'skill',
    file: replayFile,
    before: replayV1,
    after: replayV1.replace('line three', 'LINE THREE'),
    patch: { oldString: 'line three', newString: 'LINE THREE', replaceAll: true },
    tier: 'user-authored',
  })
  await applyPending(replayRoot, replayFirst.id)
  const replayed = await applyPending(replayRoot, replaySecond.id)
  equals(replayed.rebased, true, 'the second approval is reported as rebased')
  equals(
    await readFile(replayFile, 'utf8'),
    'LINE ONE\nline two\nLINE THREE\n',
    'both patches landed even though the second was based on the old text',
  )

  // Two proposals staged in one pass can carry the same `at`: it only has
  // millisecond resolution. Sorting on it alone left the queue's order to the
  // directory listing, which differs between filesystems, so the "newest"
  // proposal could be the older one and its parent check pointed at the wrong
  // sibling. The id carries a per-millisecond sequence, which orders a pass.
  console.log('proposals staged in the same millisecond keep their order')
  const orderRoot = join(scratch, 'pending-order-root')
  const orderDir = join(orderRoot, '.curator', 'pending')
  await mkdir(orderDir, { recursive: true })
  const sameAt = '2026-12-13T09:45:57.250Z'
  const orderOlder = pendingId(1_700_000_000_000)
  const orderNewer = pendingId(1_700_000_000_000)
  const writeOrderRecord = (id, skill) =>
    writeFile(
      join(orderDir, `${id}.json`),
      `${JSON.stringify(
        {
          id,
          at: sameAt,
          actor: 'review',
          action: 'patch',
          skill,
          scope: 'user',
          path: `${skill}/SKILL.md`,
          before: null,
          after: null,
          tier: 'user-authored',
          reason: 'order probe',
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
  // Written newest-first on purpose: the directory listing must not decide.
  await writeOrderRecord(orderNewer, 'newer')
  await writeOrderRecord(orderOlder, 'older')
  const orderQueue = await listPending(orderRoot)
  equals(orderQueue.length, 2, 'both probes are listed')
  equals(orderQueue[0].id, orderNewer, 'the queue is ordered by its stamp, not by the directory listing')
  equals(orderQueue[1].id, orderOlder, 'the earlier proposal sorts after it despite an identical at')

  console.log('a replay that would land twice is refused, not guessed')
  const ambiguousFile = join(replayRoot, 'skill', 'SKILL.md')
  const ambiguousBase = await readFile(ambiguousFile, 'utf8')
  const ambiguous = await stageFileChange(replayRoot, {
    actor: 'review',
    action: 'patch',
    skill: 'skill',
    file: ambiguousFile,
    before: ambiguousBase,
    after: `${ambiguousBase}tail\n`,
    patch: { oldString: 'line two', newString: 'line two (edited)' },
    tier: 'user-authored',
  })
  // The anchor is now ambiguous in the live text: two places would change.
  await writeFile(ambiguousFile, `${ambiguousBase}line two\n`, 'utf8')
  let ambiguousError = ''
  try {
    await applyPending(replayRoot, ambiguous.id)
  } catch (error) {
    ambiguousError = String(error?.message ?? error)
  }
  ok(/changed while this proposal waited/u.test(ambiguousError), 'an ambiguous replay is refused')
  await rejectPending(replayRoot, ambiguous.id)

  console.log('approving a dependent proposal names the one that comes first')
  const chainRoot = join(scratch, 'chain-root')
  await mkdir(join(chainRoot, 'skill'), { recursive: true })
  const chainFile = join(chainRoot, 'skill', 'SKILL.md')
  await writeFile(chainFile, 'body\n', 'utf8')
  const chainPatch = await stageFileChange(chainRoot, {
    actor: 'review',
    action: 'patch',
    skill: 'skill',
    file: chainFile,
    before: 'body\n',
    after: 'body two\n',
    patch: { oldString: 'body', newString: 'body two' },
    tier: 'user-authored',
  })
  const chainRewrite = await stageFileChange(chainRoot, {
    actor: 'review',
    action: 'rewrite',
    skill: 'skill',
    file: chainFile,
    before: 'body two\n',
    after: '# Rewritten\n',
    tier: 'structural',
  })
  let orderError = ''
  try {
    await applyPending(chainRoot, chainRewrite.id)
  } catch (error) {
    orderError = String(error?.message ?? error)
  }
  ok(orderError.includes(chainPatch.id), 'the refusal names the earlier pending id')
  await applyPending(chainRoot, chainPatch.id)
  await applyPending(chainRoot, chainRewrite.id)
  equals(await readFile(chainFile, 'utf8'), '# Rewritten\n', 'in order, both land')
  equals((await listPending(chainRoot)).length, 0, 'the queue is empty afterwards')

  const head = await pendingHead(chainRoot, chainFile)
  equals(head, undefined, 'no staged proposal is left for that file')

  console.log('a dependent proposal whose base was rejected says so')
  const orphanRoot = join(scratch, 'orphan-root')
  await mkdir(join(orphanRoot, 'skill'), { recursive: true })
  const orphanFile = join(orphanRoot, 'skill', 'SKILL.md')
  await writeFile(orphanFile, 'alpha\n', 'utf8')
  const orphanBase = await stageFileChange(orphanRoot, {
    actor: 'review',
    action: 'patch',
    skill: 'skill',
    file: orphanFile,
    before: 'alpha\n',
    after: 'beta\n',
    patch: { oldString: 'alpha', newString: 'beta' },
    tier: 'user-authored',
  })
  const orphanChild = await stageFileChange(orphanRoot, {
    actor: 'review',
    action: 'patch',
    skill: 'skill',
    file: orphanFile,
    before: 'beta\n',
    after: 'gamma\n',
    patch: { oldString: 'beta', newString: 'gamma' },
    dependsOn: orphanBase.id,
    tier: 'user-authored',
  })
  let waitingError = ''
  try {
    await applyPending(orphanRoot, orphanChild.id)
  } catch (error) {
    waitingError = String(error?.message ?? error)
  }
  ok(
    waitingError.includes(orphanBase.id) && /Approve the earlier pending change/u.test(waitingError),
    'while the base is still queued, the refusal points at it',
  )
  await rejectPending(orphanRoot, orphanBase.id)
  let orphanedError = ''
  try {
    await applyPending(orphanRoot, orphanChild.id)
  } catch (error) {
    orphanedError = String(error?.message ?? error)
  }
  ok(/no longer in the queue/u.test(orphanedError), 'once the base is rejected, the refusal says the base is gone')
  equals(await readFile(orphanFile, 'utf8'), 'alpha\n', 'a proposal whose base was rejected never lands')
  await rejectPending(orphanRoot, orphanChild.id)

  const diff = pendingDiff('a\nb\nc', 'a\nB\nc')
  equals(diff.rows.filter((row) => row.kind === '-').length, 1, 'the diff names the removed line')
  equals(diff.rows.filter((row) => row.kind === '+').length, 1, 'the diff names the added line')

  console.log('recall diagnostics read the trigger, not just the body')
  const recallSiblings = [{ name: 'other-skill', description: 'Use when extracting tables from a PDF report' }]
  const language = diagnoseRecall(
    { name: 'pdf-table', description: 'Extract tables from PDFs', body: '这是中文正文。'.repeat(30) },
    recallSiblings,
  )
  ok(language.some((line) => line.includes('English while the body')), 'a language mismatch is diagnosed')
  const noTrigger = diagnoseRecall({ name: 'pdf-table', description: 'PDF tables', body: 'step 1 run the script' }, [])
  ok(noTrigger.some((line) => line.includes('no trigger')), 'a topic without a trigger is diagnosed')
  const overlap = diagnoseRecall(
    { name: 'pdf-table', description: 'Use when extracting tables from a PDF report', body: 'step 1' },
    recallSiblings,
  )
  ok(overlap.some((line) => line.includes('overlaps other-skill')), 'an unclear boundary with a sibling is diagnosed')
  const lateSiblings = [
    ...Array.from({ length: 6 }, (_, index) => ({ name: `aaa-helper-${index}`, description: `Unrelated helper ${index}` })),
    { name: 'zzz-report-tables', description: 'Use when extracting tables from a PDF report' },
  ]
  const lateOverlap = diagnoseRecall(
    { name: 'pdf-table', description: 'Use when extracting tables from a PDF report', body: 'step 1' },
    lateSiblings,
  )
  ok(
    lateOverlap.some((line) => line.includes('zzz-report-tables')),
    'a matching sibling past the first six is still compared',
  )
  const cost = catalogCost([{ name: 'a', description: 'Use when doing a thing' }, { name: 'b', description: 'Use when doing another' }])
  ok(cost.tokens > 0 && cost.skills === 2, 'the catalog cost is measured from every line')

  console.log('a global preference is not saved as a skill')
  ok(
    lintSkill({
      description: 'tone',
      body: 'Always be concise. Never use lists. Always use Chinese. Be brief. Always reply in a warm tone.',
    }).some((finding) => finding.includes('preference-shaped')),
    'preference language with no procedure is flagged',
  )

  console.log('usage reconciliation drops dead rows only')
  const usage = {
    alpha: { use_count: 2 },
    ghost: { use_count: 0, patch_count: 1 },
  }
  pruneUsage(usage, ['alpha', 'beta'])
  equals(Object.keys(usage).join(','), 'alpha', 'a deleted skill loses its row')
  equals(usage.alpha.use_count, 2, 'a live skill keeps its counts')
} finally {
  await rm(scratch, { recursive: true, force: true })
}

console.log(`\n${checks - failures}/${checks} checks passed`)
process.exit(failures === 0 ? 0 : 1)

