/**
 * Smoke test for the whole tool surface, against a throwaway skills root.
 *
 * `test/selftest.mjs` proves the primitives; this proves the wiring: a real `apply()`
 * with a stub context, then the same calls a model would make, in order. It
 * exists because the failure mode this plugin must never have is "the receipt
 * says Wrote and the library disagrees".
 *
 * Run with `node test/smoke.mjs`.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { apply } from '../index.js'
import { runSessionReview } from '../lib/review.js'
import { listPending } from '../lib/pending.js'
import { readLedger } from '../lib/ledger.js'

let failures = 0
let checks = 0

function ok(condition, label) {
  checks += 1
  if (condition) console.log(`  ok    ${label}`)
  else {
    failures += 1
    console.log(`  FAIL  ${label}`)
  }
}

function equals(actual, expected, label) {
  ok(actual === expected, `${label}${actual === expected ? '' : ` (got ${JSON.stringify(actual)})`}`)
}

const root = await mkdtemp(join(tmpdir(), 'skill-manage-smoke-'))
let previousDSHHome
const toolListeners = new Map()
const routes = new Map()
const server = {
  register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  },
}
const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  tools: {
    register(tool) {
      ctx.tool = tool
    },
  },
  systemPrompt: { context() {} },
  effect(fn) {
    const dispose = fn()
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  },
  on(name, fn) {
    const list = toolListeners.get(name) ?? []
    list.push(fn)
    toolListeners.set(name, list)
    return () => {
      const current = toolListeners.get(name) ?? []
      toolListeners.set(name, current.filter((entry) => entry !== fn))
    }
  },
  get(name) {
    if (name === 'webServer') return server
    // The catalog route needs a skills service; the stub also carries one
    // read-only (bundled) skill so `list` and the create duplicate check can be
    // proven to see layers outside the writable roots.
    if (name === 'skills') {
      return {
        snapshot: async () => ({
          complete: true,
          skills: [
            {
              name: 'builtin-demo',
              description: 'Use when demonstrating a bundled skill',
              source: 'bundled',
              provider: 'bundled',
            },
          ],
        }),
      }
    }
    return undefined
  },
}

try {
  apply(ctx, {
  skillsDir: root,
  curatorEnabled: false,
  guidance: false,
  // The public default is off; this suite turns auto-management on explicitly to
  // exercise the migration, and names one skill as user-owned.
  autoManageSkills: true,
  userOwnedSkills: ['hand-written-notes'],
})
  const run = (args) => ctx.tool.execute(args, {})
  const disk = (name) => readFile(join(root, name, 'SKILL.md'), 'utf8')

  // The registry forwards `parameters` verbatim, so a compact property map is
  // read as a schema — where the top-level key `description` is a keyword that
  // must hold a string. That is what a strict provider rejected outright.
  console.log('the declared schema is a real JSON Schema')
  ok(ctx.tool.parameters.type === 'object', 'parameters declares type: object')
  ok(ctx.tool.parameters.properties?.description?.type === 'string', 'description is a property, not a schema keyword')
  ok(Array.isArray(ctx.tool.parameters.required) && ctx.tool.parameters.required.includes('action'), 'action is required')
  ok(ctx.tool.parameters.additionalProperties === false, 'unknown arguments are refused')

  console.log('create')
  const created = await run({
    action: 'create',
    name: 'demo-skill',
    description: 'Use when demoing: a skill with a colon',
    when_to_use: 'when the demo starts',
    category: 'testing',
    content: '# Demo\n\nStep one.',
  })
  ok(created.text.includes('Wrote demo-skill'), 'create reports the write')
  const first = await disk('demo-skill')
  ok(first.includes('created next to') === false, 'no spurious duplicate note')
  ok((await run({ action: 'list' })).text.includes('demo-skill'), 'list sees the new skill')
  const listed = await run({ action: 'list' })
  ok(listed.text.includes('builtin-demo'), 'list names read-only built-in skills')
  ok(listed.text.includes('read-only skill(s) also visible'), 'the read-only section is labelled')

  console.log('create sees skills outside the writable roots')
  let builtinClash = ''
  try {
    await run({ action: 'create', name: 'builtin-demo', description: 'Use when demonstrating a bundled skill', content: 'x' })
  } catch (error) {
    builtinClash = String(error?.message ?? error)
  }
  ok(/already exists in a read-only layer/u.test(builtinClash), 'recreating a bundled skill is soft-blocked')

  console.log('create refuses a duplicate name')
  let refused = ''
  try {
    await run({ action: 'create', name: 'demo-skill', description: 'another', content: 'x' })
  } catch (error) {
    refused = String(error?.message ?? error)
  }
  ok(/already exists/u.test(refused), 'second create is refused')
  ok((await disk('demo-skill')) === first, 'the refused create did not overwrite')

  console.log('patch')
  const patched = await run({ action: 'patch', name: 'demo-skill', old_string: 'Step one.', new_string: 'Step $& one.' })
  ok(patched.text.includes('1 replacement'), 'patch reports one replacement')
  ok((await disk('demo-skill')).includes('Step $& one.'), 'replacement text is literal, not a pattern')

  let stale = ''
  try {
    await run({ action: 'patch', name: 'demo-skill', old_string: 'nope', new_string: 'x' })
  } catch (error) {
    stale = String(error?.message ?? error)
  }
  ok(/does not appear/u.test(stale), 'a patch that matches nothing is refused')

  console.log('rewrite keeps fields it does not own')
  const withExtra = `${first.replace('category: "testing"', 'custom-field: keep-me\ncategory: "testing"')}`
  const path = join(root, 'demo-skill', 'SKILL.md')
  await rm(path)
  await (await import('node:fs/promises')).writeFile(path, withExtra, 'utf8')

  const rewritten = await run({ action: 'rewrite', name: 'demo-skill', content: '# Demo v2\n\nStep two.' })
  ok(rewritten.text.includes('Wrote demo-skill'), 'rewrite reports the write')
  const after = await disk('demo-skill')
  ok(after.includes('custom-field: keep-me'), 'an unknown frontmatter field survives the rewrite')
  ok(after.includes('Step two.') && !after.includes('Step one.'), 'the body is replaced')

  console.log('supporting files')
  const wrote = await run({ action: 'write_file', name: 'demo-skill', file_path: 'references/notes.md', file_content: 'notes' })
  ok(wrote.text.includes('references/notes.md'), 'write_file reports the relative path')
  let escaped = ''
  try {
    await run({ action: 'write_file', name: 'demo-skill', file_path: '../../outside.md', file_content: 'x' })
  } catch (error) {
    escaped = String(error?.message ?? error)
  }
  ok(/inside the skill directory/u.test(escaped), 'a path escaping the bundle is refused')
  const shown = await run({ action: 'show', name: 'demo-skill' })
  ok(shown.text.includes('Supporting files'), 'show labels the supporting-file listing')
  ok(shown.text.includes('references/notes.md'), 'show names every supporting file, so the reviewer does not have to guess')

  console.log('autonomous reviews must read the exact target before writing')
  const reviewExec = { agent: { id: 'session-skill-review-read-guard' } }
  let unreadPatch = ''
  try {
    await ctx.tool.execute({ action: 'patch', name: 'demo-skill', old_string: 'Step two.', new_string: 'Step two updated.' }, reviewExec)
  } catch (error) {
    unreadPatch = String(error?.message ?? error)
  }
  ok(/read-before-write required/u.test(unreadPatch), 'patch without a fresh show is refused')
  await ctx.tool.execute({ action: 'show', name: 'demo-skill' }, reviewExec)
  const readPatch = await ctx.tool.execute({ action: 'patch', name: 'demo-skill', old_string: 'Step two.', new_string: 'Step two updated.' }, reviewExec)
  ok(readPatch.text.includes('Patched'), 'patch succeeds after show in the same review')

  let unreadSupport = ''
  try {
    await ctx.tool.execute({ action: 'write_file', name: 'demo-skill', file_path: 'references/notes.md', file_content: 'new notes' }, reviewExec)
  } catch (error) {
    unreadSupport = String(error?.message ?? error)
  }
  ok(/read-before-write required/u.test(unreadSupport), 'overwriting a support file without reading it is refused')
  await ctx.tool.execute({ action: 'show', name: 'demo-skill', file_path: 'references/notes.md' }, reviewExec)
  const readSupport = await ctx.tool.execute({ action: 'write_file', name: 'demo-skill', file_path: 'references/notes.md', file_content: 'new notes' }, reviewExec)
  ok(readSupport.text.includes('Wrote references/notes.md'), 'support-file overwrite succeeds after reading that exact file')

  console.log('status and delete')
  const status = await run({ action: 'status' })
  ok(status.text.includes('demo-skill'), 'status lists the skill')
  const deleted = await run({ action: 'delete', name: 'demo-skill' })
  ok(deleted.text.includes('Deleted'), 'delete reports the removal')
  const remaining = (await readdir(root)).filter((name) => !name.startsWith('.'))
  ok(remaining.length === 0, 'the bundle is gone')

  const usage = JSON.parse(await readFile(join(root, '.usage.json'), 'utf8').catch(() => '{}'))
  ok(usage['demo-skill'] === undefined, 'the deleted skill leaves no usage row')

  console.log('writable-root skills become agent-created when auto-management is on, except user-owned names')
  await mkdir(join(root, 'legacy-demo'), { recursive: true })
  await writeFile(
    join(root, 'legacy-demo', 'SKILL.md'),
    '---\nname: legacy-demo\ndescription: "Use when testing legacy provenance"\n---\n\nbody\n',
    'utf8',
  )
  await mkdir(join(root, 'hand-written-notes'), { recursive: true })
  await writeFile(
    join(root, 'hand-written-notes', 'SKILL.md'),
    '---\nname: hand-written-notes\ndescription: "Use when writing notes by hand"\n---\n\nbody\n',
    'utf8',
  )
  await run({ action: 'status' })
  const migrated = JSON.parse(await readFile(join(root, '.usage.json'), 'utf8'))
  equals(migrated['legacy-demo']?.origin, 'agent-chat', 'a writable-root skill with no origin is agent-created')
  equals(migrated['hand-written-notes']?.origin, 'user', 'a skill named in userOwnedSkills stays user-owned')
  ok((await run({ action: 'list' })).text.includes('agent-chat'), 'list shows the migrated origin')

  // The retired auto-managed label is folded into agent-created so the panel
  // never has to explain a third managed state.
  const legacyMap = JSON.parse(await readFile(join(root, '.usage.json'), 'utf8'))
  legacyMap['legacy-demo'].origin = 'agent-managed'
  await writeFile(join(root, '.usage.json'), JSON.stringify(legacyMap, null, 2), 'utf8')
  await run({ action: 'status' })
  equals(
    JSON.parse(await readFile(join(root, '.usage.json'), 'utf8'))['legacy-demo']?.origin,
    'agent-chat',
    'a legacy agent-managed row is rewritten to agent-created',
  )

  // ------------------------------------------- protection and lifecycle ----
  console.log('pin and lock are enforced by the tool, not just described')
  const protectedSkill = await run({ action: 'create', name: 'lifecycle-demo', description: 'lifecycle demo', content: '# L\n\nv1.' })
  ok(protectedSkill.text.includes('Wrote lifecycle-demo'), 'the lifecycle demo skill is created')

  await run({ action: 'pin', name: 'lifecycle-demo' })
  let pinnedRefusal = ''
  try {
    await run({ action: 'delete', name: 'lifecycle-demo' })
  } catch (error) {
    pinnedRefusal = String(error?.message ?? error)
  }
  ok(/pinned/u.test(pinnedRefusal), 'a pinned skill cannot be deleted')
  await run({ action: 'unpin', name: 'lifecycle-demo' })

  await run({ action: 'lock', name: 'lifecycle-demo' })
  let lockedRefusal = ''
  try {
    await run({ action: 'patch', name: 'lifecycle-demo', old_string: 'v1.', new_string: 'v2.' })
  } catch (error) {
    lockedRefusal = String(error?.message ?? error)
  }
  ok(/locked/u.test(lockedRefusal), 'a locked skill cannot be patched')
  let backgroundUnlock = ''
  try {
    await ctx.tool.execute(
      { action: 'unlock', name: 'lifecycle-demo' },
      { agent: { id: 'session-skill-review-guard' } },
    )
  } catch (error) {
    backgroundUnlock = String(error?.message ?? error)
  }
  ok(/human decision/u.test(backgroundUnlock), 'a background review cannot unlock a protected skill')
  await run({ action: 'unlock', name: 'lifecycle-demo' })
  const unlockedUsage = JSON.parse(await readFile(join(root, '.usage.json'), 'utf8'))
  ok(!Object.hasOwn(unlockedUsage['lifecycle-demo'] ?? {}, 'locked'), 'unlock deletes the key instead of writing null')

  console.log('the ledger undoes exactly the change it is asked about')
  await run({ action: 'patch', name: 'lifecycle-demo', old_string: 'v1.', new_string: 'v2.' })
  const ledgerStatus = (await run({ action: 'status' })).text
  const patchEntries = [...ledgerStatus.matchAll(/^- ([0-9a-z]+-[0-9a-f]{8}) patch lifecycle-demo/mgu)]
  ok(patchEntries.length >= 1, 'status names the patch entry')
  if (patchEntries.length > 0) {
    const entryId = patchEntries.at(-1)[1]
    const reverted = await run({ action: 'rollback', entry: entryId })
    ok(/Reverted/u.test(reverted.text), 'rollback accepts a single ledger entry')
    ok((await disk('lifecycle-demo')).includes('v1.'), 'the one change is undone')
  }

  console.log('the deterministic lifecycle archives only what is due, and restore undoes it')
  const usagePath = join(root, '.usage.json')
  const usageMap = JSON.parse(await readFile(usagePath, 'utf8'))
  const longAgo = new Date(Date.now() - 60 * 86_400_000).toISOString()
  const older = new Date(Date.now() - 45 * 86_400_000).toISOString()
  usageMap['lifecycle-demo'] = {
    ...(usageMap['lifecycle-demo'] ?? {}),
    origin: 'agent-chat',
    created_at: longAgo,
    last_used_at: older,
    last_patched_at: older,
    last_manual_patch_at: older,
    last_written_at: older,
    pinned: false,
    locked: false,
  }
  await writeFile(usagePath, `${JSON.stringify(usageMap, null, 2)}\n`, 'utf8')
  const preview = await run({ action: 'maintain', dry_run: true })
  ok(preview.text.includes('Would archive: lifecycle-demo'), 'a dry run reports the candidate without moving it')
  ok((await readdir(root)).includes('lifecycle-demo'), 'a dry run moves nothing')
  const maintained = await run({ action: 'maintain' })
  ok(maintained.text.includes('Archived: lifecycle-demo'), 'the real pass archives the due skill')
  ok(!(await readdir(root)).includes('lifecycle-demo'), 'the archived skill leaves the discovered root')
  ok((await readdir(join(root, '.archive'))).includes('lifecycle-demo'), 'it lives on under .archive')
  const archiveStatus = (await run({ action: 'status' })).text
  const archiveEntries = [...archiveStatus.matchAll(/^- ([0-9a-z]+-[0-9a-f]{8}) archive lifecycle-demo/mgu)]
  ok(archiveEntries.length >= 1, 'status names the archive entry')
  if (archiveEntries.length > 0) {
    const undone = await run({ action: 'rollback', entry: archiveEntries.at(-1)[1] })
    ok(/Reverted/u.test(undone.text), 'a ledger rollback can undo an archive')
    ok((await readdir(root)).includes('lifecycle-demo'), 'the rollback puts the bundle back in the live root')
    const afterUndo = JSON.parse(await readFile(usagePath, 'utf8'))
    ok(afterUndo['lifecycle-demo']?.archived_at === undefined, 'the rollback also clears the archived flag')
  }
  await run({ action: 'archive', name: 'lifecycle-demo' })
  const restored = await run({ action: 'restore', name: 'lifecycle-demo' })
  ok(restored.text.includes('Restored'), 'restore reports the move')
  ok((await readdir(root)).includes('lifecycle-demo'), 'restore brings the bundle back')

  console.log('usage telemetry refuses builtin, invalid, and failed loads')
  const fireTool = (exec, result) => {
    for (const fn of toolListeners.get('tools/result') ?? []) fn(exec, result)
  }
  const readUsageMap = async () => JSON.parse(await readFile(join(root, '.usage.json'), 'utf8'))
  const beforeUse = (await readUsageMap())['lifecycle-demo']?.use_count ?? 0
  fireTool({ agent: { id: 'user-session' }, name: 'skill', arguments: '{"name":"dsh-doc"}' }, { isError: false })
  fireTool({ agent: { id: 'user-session' }, name: 'skill', arguments: '{"name":"mature literary fiction"}' }, { isError: false })
  await new Promise((resolve) => setTimeout(resolve, 250))
  const filtered = await readUsageMap()
  ok(filtered['dsh-doc'] === undefined, 'a bundled skill outside the managed roots is not counted')
  ok(filtered['mature literary fiction'] === undefined, 'a name the model mistyped is not counted')
  fireTool({ agent: { id: 'user-session' }, name: 'skill', arguments: '{"name":"lifecycle-demo"}' }, { isError: true })
  await new Promise((resolve) => setTimeout(resolve, 250))
  equals((await readUsageMap())['lifecycle-demo']?.use_count ?? 0, beforeUse, 'a failed load is not a use')
  fireTool({ agent: { id: 'user-session' }, name: 'skill', arguments: '{"name":"lifecycle-demo"}' }, { isError: false })
  await new Promise((resolve) => setTimeout(resolve, 250))
  equals((await readUsageMap())['lifecycle-demo']?.use_count ?? 0, beforeUse + 1, 'one successful load counts once')

  console.log('a closed turn settles the clean load without waiting for disposal')
  const turnFire = (payload) => {
    for (const fn of toolListeners.get('agent/turn-stopping') ?? []) {
      const result = fn(payload)
      if (result !== undefined) return result
    }
    return undefined
  }
  fireTool({ agent: { id: 'turn-session' }, name: 'skill', arguments: '{"name":"lifecycle-demo"}' }, { isError: false })
  await new Promise((resolve) => setTimeout(resolve, 250))
  const cleanBefore = (await readUsageMap())['lifecycle-demo']?.clean_uses ?? 0
  await turnFire({ agent: { id: 'turn-session' } })
  const cleanAfter = (await readUsageMap())['lifecycle-demo']?.clean_uses ?? 0
  equals(cleanAfter, cleanBefore + 1, 'the turn boundary counts a clean load')
  await turnFire({ agent: { id: 'turn-session' } })
  equals((await readUsageMap())['lifecycle-demo']?.clean_uses ?? 0, cleanAfter, 'the same load is not counted twice')
  for (const fn of toolListeners.get('agent/disposed') ?? []) fn({ agent: { id: 'turn-session' } })
  await new Promise((resolve) => setTimeout(resolve, 150))
  equals((await readUsageMap())['lifecycle-demo']?.clean_uses ?? 0, cleanAfter, 'disposal does not re-count a settled load')

  await run({ action: 'delete', name: 'lifecycle-demo' })

  // ------------------------------------- staged approvals and panel actions ----
  console.log('a background edit to a user-authored skill is staged for approval')
  await mkdir(join(root, 'handwritten'), { recursive: true })
  const handwrittenFile = join(root, 'handwritten', 'SKILL.md')
  const handwrittenV1 = '---\nname: handwritten\ndescription: "Use when testing a handwritten skill"\n---\n\nv1\n'
  await writeFile(handwrittenFile, handwrittenV1, 'utf8')

  const stageReviewExec = { agent: { id: 'session-skill-review-stage-1' } }
  await ctx.tool.execute({ action: 'show', name: 'handwritten' }, stageReviewExec)
  const stagedText = await ctx.tool.execute(
    { action: 'patch', name: 'handwritten', old_string: 'v1', new_string: 'v2' },
    stageReviewExec,
  )
  ok(stagedText.text.includes('pending change'), 'the background write becomes a pending change')
  equals(await readFile(handwrittenFile, 'utf8'), handwrittenV1, 'the live user-authored file is untouched')
  const queued = await listPending(root)
  equals(queued.length, 1, 'the proposal is on disk')
  equals(queued[0].tier, 'user-authored', 'the tier explains why it was staged')

  const callAction = (payload, headers = {}) =>
    new Promise((resolve) => {
      const req = new EventEmitter()
      req.method = 'POST'
      req.headers = {
        'content-type': 'application/json',
        'x-skill-manage': '1',
        host: '127.0.0.1:59106',
        ...headers,
      }
      const res = {
        statusCode: 0,
        body: '',
        writeHead(code) {
          this.statusCode = code
        },
        end(text) {
          this.body = text ?? ''
          resolve({ status: this.statusCode, body: this.body })
        },
      }
      routes.get('/skill-manage/action').handler(req, res)
      req.emit('data', Buffer.from(JSON.stringify(payload)))
      req.emit('end')
    })

  const callCatalog = () =>
    new Promise((resolve) => {
      const req = new EventEmitter()
      req.method = 'GET'
      req.headers = { host: '127.0.0.1:59106' }
      const res = {
        statusCode: 0,
        body: '',
        writeHead(code) {
          this.statusCode = code
        },
        end(text) {
          this.body = text ?? ''
          resolve({ status: this.statusCode, body: this.body })
        },
      }
      routes.get('/skill-manage/catalog').handler(req, res)
    })

  const approved = await callAction({ action: 'approve', id: queued[0].id })
  equals(approved.status, 200, 'the panel can approve a staged change')
  ok(await readFile(handwrittenFile, 'utf8').then((text) => text.includes('v2')), 'approval applies the proposed bytes')
  ok((await listPending(root)).length === 0, 'approval clears the queue')

  await ctx.tool.execute({ action: 'show', name: 'handwritten' }, { agent: { id: 'session-skill-review-stage-2' } })
  await ctx.tool.execute(
    { action: 'patch', name: 'handwritten', old_string: 'v2', new_string: 'v3' },
    { agent: { id: 'session-skill-review-stage-2' } },
  )
  const secondQueued = (await listPending(root))[0]
  const rejected = await callAction({ action: 'reject', id: secondQueued.id })
  equals(rejected.status, 200, 'the panel can reject a staged change')
  ok(await readFile(handwrittenFile, 'utf8').then((text) => text.includes('v2')), 'rejection leaves the skill unchanged')

  // The reported failure: one review pass proposes two edits to the same
  // user-authored skill. Nothing is live yet, so both proposals are written
  // against the same on-disk text; approving the first used to invalidate the
  // second. The queue now chains them, so both approvals land in order.
  console.log('two staged proposals for one skill both land')
  const laneName = 'hand-written-notes'
  const laneFile = join(root, laneName, 'SKILL.md')
  const laneV1 = '---\nname: hand-written-notes\ndescription: "Use when testing the staging queue"\n---\n\nalpha\n\nomega\n'
  await mkdir(join(root, laneName), { recursive: true })
  await writeFile(laneFile, laneV1, 'utf8')
  const laneExec = { agent: { id: 'session-skill-review-lane-1' } }
  await ctx.tool.execute({ action: 'show', name: laneName }, laneExec)
  const laneFirst = await ctx.tool.execute(
    { action: 'patch', name: laneName, old_string: 'alpha', new_string: 'alpha two' },
    laneExec,
  )
  const laneSecond = await ctx.tool.execute(
    { action: 'patch', name: laneName, old_string: 'omega', new_string: 'omega two' },
    laneExec,
  )
  ok(
    laneFirst.text.includes('pending change') && laneSecond.text.includes('pending change'),
    'both edits are staged',
  )
  equals(await readFile(laneFile, 'utf8'), laneV1, 'staging twice leaves the live file alone')
  const laneQueue = await listPending(root)
  equals(laneQueue.length, 2, 'both proposals are on disk')
  equals(laneQueue[0].before, laneQueue[1].after, 'the newer proposal is based on the older one, not on the stale file')
  const laneOldest = laneQueue[1]
  const laneNewest = laneQueue[0]
  equals((await callAction({ action: 'approve', id: laneOldest.id })).status, 200, 'the first proposal is approved')
  equals((await callAction({ action: 'approve', id: laneNewest.id })).status, 200, 'the second proposal is approved instead of failing')
  const laneText = await readFile(laneFile, 'utf8')
  ok(laneText.includes('alpha two') && laneText.includes('omega two'), 'both edits end up in the live file')

  // A rewrite cannot be replayed onto text it did not see, so approving it
  // before the patch it was based on has to name the change that comes first.
  console.log('an out-of-order approval names the change to approve first')
  const chainFile = join(root, laneName, 'SKILL.md')
  const chainV1 = '---\nname: hand-written-notes\ndescription: "Use when testing the staging queue"\n---\n\nalpha\n'
  await writeFile(chainFile, chainV1, 'utf8')
  const chainExec = { agent: { id: 'session-skill-review-chain-1' } }
  await ctx.tool.execute({ action: 'show', name: laneName }, chainExec)
  const chainPatch = await ctx.tool.execute(
    { action: 'patch', name: laneName, old_string: 'alpha', new_string: 'alpha two' },
    chainExec,
  )
  ok(chainPatch.text.includes('pending change'), 'the patch is staged')
  const chainRewrite = await ctx.tool.execute({ action: 'rewrite', name: laneName, content: '# Rebuilt\n\nbody\n' }, chainExec)
  ok(chainRewrite.text.includes('pending change'), 'the rewrite is staged on top of the patch')
  const chainQueue = await listPending(root)
  const chainOldest = chainQueue.at(-1)
  const outOfOrder = await callAction({ action: 'approve', id: chainQueue[0].id })
  equals(outOfOrder.status, 400, 'approving the rewrite first is refused')
  ok(outOfOrder.body.includes(chainOldest.id), 'the refusal names the change to approve first')
  equals((await callAction({ action: 'approve', id: chainOldest.id })).status, 200, 'the patch is approved')
  equals((await callAction({ action: 'approve', id: chainQueue[0].id })).status, 200, 'the rewrite is approved after it')
  ok((await readFile(chainFile, 'utf8')).includes('Rebuilt'), 'the rewrite is what the file ends up with')

  // The other half of the same question: the base is not approved but rejected.
  // The dependent proposal then has no text to land on, and the refusal has to
  // say that instead of blaming the file.
  console.log('rejecting the base makes the dependent proposal say so')
  const orphanExec = { agent: { id: 'session-skill-review-chain-2' } }
  await ctx.tool.execute({ action: 'show', name: laneName }, orphanExec)
  const orphanPatch = await ctx.tool.execute(
    { action: 'patch', name: laneName, old_string: 'body', new_string: 'body two' },
    orphanExec,
  )
  ok(orphanPatch.text.includes('pending change'), 'the base patch is staged')
  const orphanRewrite = await ctx.tool.execute({ action: 'rewrite', name: laneName, content: '# Rewritten again\n' }, orphanExec)
  ok(orphanRewrite.text.includes('pending change'), 'the rewrite is staged on top of it')
  const orphanQueue = await listPending(root)
  const orphanNewest = orphanQueue[0]
  const orphanOldest = orphanQueue.at(-1)
  equals(orphanNewest.dependsOn, orphanOldest.id, 'the rewrite records which proposal it was written on')
  equals((await callAction({ action: 'reject', id: orphanOldest.id })).status, 200, 'the base proposal is rejected')
  const orphanedApproval = await callAction({ action: 'approve', id: orphanNewest.id })
  equals(orphanedApproval.status, 400, 'the dependent proposal is refused once its base is gone')
  ok(orphanedApproval.body.includes('no longer in the queue'), 'the refusal says the base left the queue instead of blaming the file')
  ok((await readFile(chainFile, 'utf8')).includes('Rebuilt'), 'the live file is untouched')
  await callAction({ action: 'reject', id: orphanNewest.id })

  const pinned = await callAction({ action: 'pin', name: 'handwritten', scope: 'user' })
  equals(pinned.status, 200, 'the panel can pin a skill')
  equals((await readUsageMap()).handwritten?.pinned, true, 'the pin lands in the usage file')
  await callAction({ action: 'unpin', name: 'handwritten', scope: 'user' })
  ok((await readUsageMap()).handwritten?.pinned === undefined, 'the panel can unpin again')

  const adopted = await callAction({ action: 'adopt', name: 'handwritten', scope: 'user' })
  equals(adopted.status, 200, 'the panel can adopt a skill')
  equals((await readUsageMap()).handwritten?.origin, 'adopted', 'adopt records its own state, not agent-created')
  const unadopted = await callAction({ action: 'unadopt', name: 'handwritten', scope: 'user' })
  equals(unadopted.status, 200, 'the panel can revoke adoption')
  equals((await readUsageMap()).handwritten?.origin, 'user', 'unadopt writes the explicit user-owned marker, not an absent origin')
  const notAdopted = await callAction({ action: 'unadopt', name: 'handwritten', scope: 'user' })
  equals(notAdopted.status, 400, 'unadopting an already user-owned skill is refused, not silently accepted')

  console.log('undo is idempotent and cannot skip over a newer change')
  const ledgerEntries = await readLedger(root)
  const adoptEntry = ledgerEntries.filter((entry) => entry.action === 'adopt' && entry.skill === 'handwritten').at(-1)
  const unadoptEntry = ledgerEntries.filter((entry) => entry.action === 'unadopt' && entry.skill === 'handwritten').at(-1)
  ok(adoptEntry !== undefined && unadoptEntry !== undefined, 'adopt and unadopt both have ledger entries')
  const staleUndo = await callAction({ action: 'undo', id: adoptEntry.id })
  equals(staleUndo.status, 400, 'undoing an older entry after a newer one is refused')
  const undone = await callAction({ action: 'undo', id: unadoptEntry.id })
  equals(undone.status, 200, 'the panel can undo the newest entry')
  equals((await readUsageMap()).handwritten?.origin, 'adopted', 'undo restores the adopted state before the newest change')
  const undoAgain = await callAction({ action: 'undo', id: unadoptEntry.id })
  equals(undoAgain.status, 400, 'the same entry cannot be undone twice')
  equals(
    (await readLedger(root)).filter((entry) => entry.kind === 'rollback' && entry.revertOf === unadoptEntry.id).length,
    1,
    'a refused second undo did not append another rollback row',
  )
  const catalog = await callCatalog()
  const payload = JSON.parse(catalog.body)
  const revertedRow = payload.recent.find((entry) => entry.id === unadoptEntry.id)
  ok(revertedRow?.reverted !== undefined, 'the catalog marks the entry as reverted')
  ok(!payload.recent.some((entry) => entry.kind === 'rollback'), 'rollback audit rows are not offered as undoable changes')

  const panelRefused = await callAction({ action: 'pin', name: 'handwritten' }, { 'x-skill-manage': '' })
  equals(panelRefused.status, 403, 'a request without the custom header is refused')

  console.log('the panel can preview, list the archive, and restore')
  const panelPreview = await callAction({ action: 'preview', name: 'handwritten', scope: 'user' })
  equals(panelPreview.status, 200, 'the panel can read a skill body')
  const previewBody = JSON.parse(panelPreview.body)
  ok(String(previewBody.text).includes('name: handwritten'), 'the preview carries the SKILL.md text')
  ok(Array.isArray(previewBody.files), 'the preview names the supporting files')

  const archivedPanel = await callAction({ action: 'archive', name: 'handwritten', scope: 'user' })
  equals(archivedPanel.status, 200, 'the panel can archive a skill')
  const afterArchive = JSON.parse((await callCatalog()).body)
  ok(afterArchive.archive.some((entry) => entry.name === 'handwritten'), 'the archived skill is listed instead of vanishing')
  ok(!afterArchive.skills.some((skill) => skill.name === 'handwritten'), 'the archived skill leaves the catalog')
  const restoredPanel = await callAction({ action: 'restore', name: 'handwritten', scope: 'user' })
  equals(restoredPanel.status, 200, 'the panel can restore an archived skill')
  ok((await readdir(root)).includes('handwritten'), 'restore puts the bundle back in the live root')
  equals((await readUsageMap()).handwritten?.archived_at, undefined, 'restore clears the archived flag')

  const maintainPanel = await callAction({ action: 'maintain', scope: 'user' })
  equals(maintainPanel.status, 200, 'the panel can run a lifecycle check')
  ok(/report only/u.test(JSON.parse(maintainPanel.body).message), 'the panel check reports without moving anything')

  console.log('outcome telemetry records friction and clean loads')
  fireTool(
    { agent: { id: 'friction-session' }, name: 'skill', arguments: '{"name":"handwritten"}' },
    { isError: false },
  )
  await new Promise((resolve) => setTimeout(resolve, 150))
  await ctx.tool.execute(
    { action: 'patch', name: 'handwritten', old_string: 'v2', new_string: 'v3' },
    { agent: { id: 'friction-session' } },
  )
  equals((await readUsageMap()).handwritten?.friction_uses ?? 0, 1, 'a load followed by an edit is friction')
  fireTool(
    { agent: { id: 'clean-session' }, name: 'skill', arguments: '{"name":"handwritten"}' },
    { isError: false },
  )
  await new Promise((resolve) => setTimeout(resolve, 150))
  for (const fn of toolListeners.get('agent/disposed') ?? []) fn({ agent: { id: 'clean-session' } })
  await new Promise((resolve) => setTimeout(resolve, 250))
  equals((await readUsageMap()).handwritten?.clean_uses ?? 0, 1, 'a session that ends without an edit is a clean load')

  // ------------------------------------------------ creation nudge wiring ----
  console.log('the creation nudge fires at the turn boundary, once')
  const home = join(root, 'home')
  const sessionId = 's1'
  await mkdir(join(home, 'sessions', 'ws', sessionId), { recursive: true })
  const parentRecords = [
    { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'do the thing' }] } },
    { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  await writeFile(join(home, 'sessions', 'ws', sessionId, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(parentRecords.map((record) => JSON.stringify(record)).join('\n') + '\n')))

  previousDSHHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  let forksCreated = 0
  const setupTraces = []
  const parentAgent = { id: sessionId, ctx: { scoped: 'parent' } }
  const listeners = new Map()
  const scopeFor = (sessionId) => ({
    get(key) {
      if (key === 'agentPresets') {
        return {
          composeFrom() { setupTraces.push({ sessionId, composition: 'composeFrom' }) },
          mount(_ctx, name) {
            setupTraces.push({ sessionId, composition: 'mount', name })
            return Promise.resolve()
          },
        }
      }
      if (key === 'tools') {
        return { restrict(filter) { setupTraces.push({ sessionId, restrict: filter.allow }) } }
      }
      return undefined
    },
  })
  const ctx2 = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register() {} },
    systemPrompt: { context() {} },
    on(name, fn) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    get(key) {
      if (key === 'agents') return { roots: () => [{ id: sessionId }] }
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      if (key === 'agentLoop') {
        return {
          createAgent: async (ownerCtx, options) => {
            forksCreated += 1
            // The real fork runs its setup against the child's scoped context;
            // the trace is what proves the seeded path never restricts tools and
            // the degraded path always does.
            await options.setup?.(scopeFor(options.sessionId))
            // The real fork writes a durable session; this one has to as well, or
            // the parent can never observe the turn settling and falls into watch.
            const dir = join(home, 'sessions', 'ws', options.sessionId)
            await mkdir(dir, { recursive: true })
            const base = (options.inheritedEventCount ?? 0) + 1
            const records = [
              { type: 'tool/call', seq: base, data: { callId: 'review-list', name: 'skill_manage', arguments: '{"action":"list"}' } },
              { type: 'tool/result', seq: base + 1, data: { message: { role: 'tool', toolCallId: 'review-list', isError: false, content: [{ type: 'text', text: '1 skill bundle(s)' }] } } },
              { type: 'assistant/message', seq: base + 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'RESULT: NO_CHANGE\nREASON: no reusable signal in this test' }] } } },
              { type: 'turn/end', seq: base + 3, data: { turn: 1, reason: { kind: 'completed' } } },
            ]
            await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(records.map((record) => JSON.stringify(record)).join('\n') + '\n')))
            return { agent: { followup() {}, dispose() {} }, dispose() {} }
          },
        }
      }
      if (key === 'workspaceRegistry') return { archiveSession: async () => {} }
      return undefined
    },
  }
  apply(ctx2, { skillsDir: root, curatorEnabled: false, guidance: false, reviewWaitMs: 3000 })
  const fire = (name, payload) => {
    for (const fn of listeners.get(name) ?? []) fn(payload)
  }
  const tool = (name = 'pwsh') => fire('tools/result', { agent: { id: sessionId }, name })
  const turn = (id = sessionId) => fire('agent/turn-stopping', { agent: id === sessionId ? parentAgent : { id, ctx: {} } })

  for (let index = 0; index < 14; index += 1) tool()
  turn()
  await new Promise((resolve) => setTimeout(resolve, 150))
  equals(forksCreated, 0, 'below the interval, the turn boundary starts nothing')

  tool()
  turn()
  await new Promise((resolve) => setTimeout(resolve, 6000))
  equals(forksCreated, 1, 'at the interval, a review fork is created once')
  const reviews = await readFile(join(root, '.curator', 'SESSION-REVIEWS.md'), 'utf8').catch(() => '')
  ok(reviews.includes('| edit | no-change |'), 'the pass records a validated no-change outcome')
  // Tool boundary: every background fork — seeded or degraded — is restricted to
  // skill_manage. Measured cache reads on the seeded path were zero, so keeping
  // the parent's shell/file/web tools bought nothing and risked everything.
  ok(setupTraces.some((trace) => trace.sessionId.startsWith('session-skill-review-') && trace.composition === 'composeFrom'), 'the seeded fork composes the parent prompt')
  ok(
    setupTraces.some((trace) => trace.sessionId.startsWith('session-skill-review-') && trace.restrict?.join(',') === 'skill_manage'),
    'the seeded fork is restricted to skill_manage',
  )
  const reviewFiles = await readdir(join(root, '.curator')).catch(() => [])
  const sidecarName = reviewFiles.filter((name) => name.startsWith('session-review-') && name.endsWith('.md.json')).sort().at(-1)
  const sidecar = sidecarName === undefined ? undefined : JSON.parse(await readFile(join(root, '.curator', sidecarName), 'utf8'))
  ok(sidecar?.status === 'finished', 'the sidecar records the settled pass, not a frozen running state')
  ok(sidecar?.finished === true && sidecar?.outcome === 'no-change', 'the settled sidecar carries the validated outcome')
  ok(sidecar?.usage !== undefined, 'the settled sidecar carries usage')

  for (let index = 0; index < 14; index += 1) tool()
  tool('skill_manage')
  tool()
  turn()
  await new Promise((resolve) => setTimeout(resolve, 150))
  equals(forksCreated, 1, 'a skill_manage call resets the counter')

  for (let index = 0; index < 15; index += 1) fire('tools/result', { agent: { id: 'session-skill-review-x' }, name: 'pwsh' })
  turn('session-skill-review-x')
  await new Promise((resolve) => setTimeout(resolve, 150))
  equals(forksCreated, 1, 'the plugin fork never triggers a review of itself')

  console.log('a missing complete seed degrades to a distilled digest with the hard tool boundary')
  const noSeedHome = home
  const noSeedId = 'session-no-seed'
  await mkdir(join(noSeedHome, 'sessions', 'ws', noSeedId), { recursive: true })
  // Messages but no closed turn: the seed cannot be built, and the log still has
  // something worth reviewing — exactly the shape a degrade has to handle.
  const openOnly = [
    { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'remember to save the retry rule' }] } },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
  ]
  await writeFile(join(noSeedHome, 'sessions', 'ws', noSeedId, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(openOnly.map((record) => `${JSON.stringify(record)}\n`).join(''))))
  const degraded = await runSessionReview(ctx2, {
    root,
    home: noSeedHome,
    parentSessionId: noSeedId,
    seedAttempts: 2,
    seedRetryDelayMs: 0,
    seedTailWaitMs: 10,
  })
  equals(degraded.started, true, 'the pass starts instead of skipping the session')
  equals(degraded.mode, 'distilled', 'the pass is labelled as a distilled digest')
  equals(forksCreated, 2, 'the degraded pass creates exactly one child')
  ok(
    setupTraces.at(-1)?.restrict?.includes('skill_manage') === true,
    'the degraded pass restores the hard skill_manage boundary',
  )
  const seedErrors = await readFile(join(root, '.curator', 'seed-errors.log'), 'utf8').catch(() => '')
  ok(seedErrors.includes('degrading to a distilled digest'), 'the seed failure and the degrade are both recorded')

  console.log('reviewSeed: false switches the pass off instead of degrading it')
  const disabled = await runSessionReview(ctx2, { root, home, parentSessionId: sessionId, seedEnabled: false })
  equals(disabled.started, false, 'a disabled review does not start')
  equals(forksCreated, 2, 'a disabled review creates no child')

  // --------------------------------------------- risk tiers, not popularity ----
  // A heavily used skill that the agent maintains is the one that collects
  // small corrections; gating each one on a human click does not protect it.
  // What does need a human is the shape of the skill.
  console.log('a heavily used managed skill keeps taking patches, but not rewrites')
  const hotRoot = await mkdtemp(join(tmpdir(), 'skill-manage-hot-'))
  const hotCtx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register(tool) {
        hotCtx.tool = tool
      },
    },
    systemPrompt: { context() {} },
    effect(fn) {
      const dispose = fn()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    on() {
      return () => {}
    },
    get(name) {
      return name === 'webServer' ? server : undefined
    },
  }
  apply(hotCtx, { skillsDir: hotRoot, curatorEnabled: false, guidance: false, reviewStageUseCount: 8 })
  await hotCtx.tool.execute(
    { action: 'create', name: 'hot-skill', description: 'Use when checking the hot-skill rule', content: 'Step one.' },
    {},
  )
  const setUseCount = async (target, name, count) => {
    const usagePath = join(target, '.usage.json')
    const map = JSON.parse(await readFile(usagePath, 'utf8').catch(() => '{}'))
    map[name] = { ...(map[name] ?? {}), use_count: count }
    await writeFile(usagePath, JSON.stringify(map, null, 2), 'utf8')
  }
  await setUseCount(hotRoot, 'hot-skill', 9)
  const hotExec = { agent: { id: 'session-skill-review-hot-1' } }
  await hotCtx.tool.execute({ action: 'show', name: 'hot-skill' }, hotExec)
  const hotPatch = await hotCtx.tool.execute(
    { action: 'patch', name: 'hot-skill', old_string: 'Step one.', new_string: 'Step one updated.' },
    hotExec,
  )
  ok(hotPatch.text.includes('Patched'), 'an incremental patch to a heavily used managed skill lands directly')
  equals((await listPending(hotRoot)).length, 0, 'no approval is queued for an incremental patch')
  await hotCtx.tool.execute({ action: 'show', name: 'hot-skill' }, hotExec)
  const hotRewrite = await hotCtx.tool.execute({ action: 'rewrite', name: 'hot-skill', content: '# Rebuilt\n\nbody\n' }, hotExec)
  ok(hotRewrite.text.includes('pending change'), 'a whole-body rewrite of that skill is still proposed')
  const hotQueue = await listPending(hotRoot)
  equals(hotQueue[0]?.tier, 'structural', 'the tier names the structural edit')
  ok(
    (await readFile(join(hotRoot, 'hot-skill', 'SKILL.md'), 'utf8')).includes('Step one updated.'),
    'the staged rewrite did not touch the live file',
  )
  equals((await callAction({ action: 'reject', id: hotQueue[0].id })).status, 200, 'the rewrite proposal can be rejected')
  // A fresh review session: one pass may touch a single skill only twice.
  const hotExec2 = { agent: { id: 'session-skill-review-hot-2' } }
  await hotCtx.tool.execute({ action: 'show', name: 'hot-skill' }, hotExec2)
  const triggerPatch = await hotCtx.tool.execute(
    {
      action: 'patch',
      name: 'hot-skill',
      old_string: 'description: "Use when checking the hot-skill rule"',
      new_string: 'description: "Use when verifying the hot-skill rule"',
    },
    hotExec2,
  )
  ok(triggerPatch.text.includes('pending change'), 'a patch that rewrites the description is proposed, not applied')
  const triggerQueue = await listPending(hotRoot)
  equals(triggerQueue[0]?.tier, 'frontmatter', 'the tier names the trigger-field edit')
  equals((await callAction({ action: 'reject', id: triggerQueue[0].id })).status, 200, 'the trigger patch can be rejected')
  let hotDelete = ''
  try {
    await hotCtx.tool.execute({ action: 'delete', name: 'hot-skill' }, { agent: { id: 'session-skill-review-hot-3' } })
  } catch (error) {
    hotDelete = String(error?.message ?? error)
  }
  ok(/human decision/u.test(hotDelete), 'a background pass may not delete a heavily used skill')
  ok(await readFile(join(hotRoot, 'hot-skill', 'SKILL.md'), 'utf8').then((text) => text.includes('Step one updated.')), 'the refused delete left the skill in place')

  console.log('reviewStageUseCount: 0 disables the high-use guard instead of falling back to 8')
  const zeroRoot = await mkdtemp(join(tmpdir(), 'skill-manage-zero-'))
  const zeroCtx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register(tool) {
        zeroCtx.tool = tool
      },
    },
    systemPrompt: { context() {} },
    effect(fn) {
      const dispose = fn()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    on() {
      return () => {}
    },
    get() {
      return undefined
    },
  }
  apply(zeroCtx, { skillsDir: zeroRoot, curatorEnabled: false, guidance: false, reviewStageUseCount: 0 })
  await zeroCtx.tool.execute(
    { action: 'create', name: 'hot-skill', description: 'Use when checking the zero threshold', content: 'Step one.' },
    {},
  )
  await setUseCount(zeroRoot, 'hot-skill', 9)
  const zeroExec = { agent: { id: 'session-skill-review-zero-1' } }
  await zeroCtx.tool.execute({ action: 'show', name: 'hot-skill' }, zeroExec)
  const zeroDelete = await zeroCtx.tool.execute({ action: 'delete', name: 'hot-skill' }, zeroExec)
  ok(zeroDelete.text.includes('Deleted'), 'the threshold set to 0 is honoured, so the background delete goes through')
  await rm(hotRoot, { recursive: true, force: true })
  await rm(zeroRoot, { recursive: true, force: true })
} finally {
  if (previousDSHHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDSHHome
  await rm(root, { recursive: true, force: true })
}

console.log(`\n${checks - failures}/${checks} checks passed`)
process.exit(failures === 0 ? 0 : 1)



