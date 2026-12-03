/**
 * The panel's catalog payload and the read-only route it answers.
 *
 * Split out of the tool body so the tool can keep its guards and its writer lane
 * in one place: this module only reads the effective catalog, joins usage and
 * ledger state onto it, and serves it to the browser half over a same-origin GET.
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { listArchived } from './lifecycle.js'
import { budgetStatus } from './budget.js'
import { listPending, pendingDiff } from './pending.js'
import { readLedger } from './ledger.js'
import { listBundles, readSummary } from './bundles.js'
import { projectSkillsRoot } from './paths.js'
import {
  ORIGIN_AGENT_CHAT,
  ORIGIN_AGENT_MANAGED,
  ORIGIN_USER,
  lifecycleState,
  pruneUsage,
} from './usage.js'
import { mutateUsageFile, readUsageFile } from './usagefile.js'
/** Names the harness would actually load from one root. */
async function liveSkillNames(root) {
  const names = []
  for (const bundle of await listBundles(root)) {
    const summary = await readSummary(root, bundle)
    // A bundle whose frontmatter is temporarily broken still exists, so its
    // history is kept under the directory name rather than thrown away.
    names.push(summary.name)
  }
  return names
}

/**
 * Drop usage records whose skill is gone, then report what is live.
 *
 * `pruneUsage` existed from the start but nothing called it, so a deleted skill
 * — or one a rollback removed — kept its row forever. That is not just clutter:
 * recreating the name inherited the dead skill's counts, and "written but never
 * loaded" was then reported from a record about something else. Reconciling
 * against the directory is the only definition of "live" that cannot drift.
 *
 * This is also the one migration point for provenance: a writable-root skill
 * with no recorded origin becomes agent-created (or user-owned when named in
 * `userOwnedSkills`), and the retired `agent-managed` origin is folded into
 * `agent-chat`. `adopted` survives: it records a deliberate human hand-off and
 * the panel shows it as its own state. Doing it here means every read path —
 * status, maintain, curator findings, panel undo — sees the same answer.
 *
 * @param root - the skills root.
 * @param options - `autoManageSkills` and `userOwnedSkills`.
 * @returns the live skill names.
 */
export async function reconcileUsage(root, options = {}) {
  const names = await liveSkillNames(root)
  const userOwned = new Set(
    (Array.isArray(options.userOwnedSkills) ? options.userOwnedSkills : [])
      .map((value) => String(value).trim())
      .filter((value) => value !== ''),
  )
  await mutateUsageFile(root, (usage, now) => {
    for (const name of names) {
      const entry = usage[name] ?? (usage[name] = { created_at: new Date(now).toISOString() })
      if (userOwned.has(name)) {
        // The user's own prose wins even over an old adopt: this is a policy
        // boundary, not a suggestion.
        if (entry.origin !== ORIGIN_USER) entry.origin = ORIGIN_USER
        continue
      }
      // The retired auto-managed label is rewritten even with auto-management
      // off: it always meant "the agent owns this", and the panel has no third
      // managed state to show it in.
      if (entry.origin === ORIGIN_AGENT_MANAGED) {
        entry.origin = ORIGIN_AGENT_CHAT
        continue
      }
      if ((entry.origin === undefined || entry.origin === null) && options.autoManageSkills === true) {
        entry.origin = ORIGIN_AGENT_CHAT
      }
    }
    // An archived skill's directory left the discovered root, but its record is
    // what lets `restore` and the lifecycle report still see it. Keep those rows.
    const archived = Object.keys(usage).filter((name) => usage[name]?.archived_at !== undefined && usage[name]?.archived_at !== null)
    pruneUsage(usage, [...names, ...archived])
  })
  return names
}

/**
 * The read-only route the Skill Manager panel reads.
 *
 * This is the one channel both halves own: a third-party package cannot declare
 * a Remote namespace, so the browser half fetches a plain same-origin GET that
 * this half answers. The route takes no input beyond the directory to view, so
 * it can never mutate a skill.
 */
export const CATALOG_PATH = '/skill-manage/catalog'

/** The one mutating route the panel uses; same-origin + custom header only. */
export const ACTION_PATH = '/skill-manage/action'

/** Keep the summary shape stable for the panel; unknown fields are dropped. */
function summarize(skill) {
  return {
    name: String(skill?.name ?? ''),
    description: String(skill?.description ?? ''),
    source: String(skill?.source ?? ''),
    provider: String(skill?.provider ?? ''),
    whenToUse: typeof skill?.whenToUse === 'string' ? skill.whenToUse : undefined,
    path: typeof skill?.path === 'string' ? skill.path : undefined,
    modelInvocable: skill?.invocation?.modelInvocable !== false,
  }
}

/** preset id → acquired scope handle; one per preset, released on unload. */
const scopeHandles = new Map()

/**
 * Resolve the layer chain one preset contributes.
 *
 * `SkillViewOptions.scope` wants a `ScopeKey`, and an agent context is not one:
 * passing a context read the global layer back. `agentPresets.acquireScope(id)`
 * is the registry's own way to obtain the key, so one is acquired per preset and
 * reused for the life of the plugin.
 *
 * @param ctx - the plugin context.
 * @param preset - the composed preset id, or an empty string.
 * @returns the scope key, or undefined when this composition cannot supply one.
 */
async function acquireScope(ctx, preset) {
  if (preset === '') return undefined
  const cached = scopeHandles.get(preset)
  if (cached !== undefined) return cached?.key
  const presets = ctx.get('agentPresets')
  if (presets === undefined || typeof presets.acquireScope !== 'function') return undefined
  const handle = await presets.acquireScope(preset)
  scopeHandles.set(preset, handle)
  return handle?.key
}

/** Release every acquired scope; called when the plugin unloads. */
export function disposeScopeHandles() {
  for (const handle of scopeHandles.values()) {
    try {
      if (typeof handle?.[Symbol.asyncDispose] === 'function') {
        Promise.resolve(handle[Symbol.asyncDispose]()).catch(() => {})
      } else if (typeof handle?.dispose === 'function') {
        Promise.resolve(handle.dispose()).catch(() => {})
      }
    } catch {
      // A failed release must not break unload.
    }
  }
  scopeHandles.clear()
}

/**
 * Read the session's effective catalog: the merged union of the global layer
 * and the layer chains the live agents contribute.
 *
 * The scope matters: a bare read merges only the global layer, which would hide
 * every skill an agent preset contributes. Passing a live agent's context as
 * the scope makes the read merge that agent's layer chain, which is exactly the
 * catalog the user's sessions see. When no agent is live the read falls back to
 * the global layer rather than failing.
 *
 * This is separated from `catalogPayload` because two callers need different
 * halves: the panel wants the catalog plus usage, pending records, the ledger,
 * and today's budget; `list`/`create` want only the read-only names, and making
 * them pay for a full usage reconcile, every pending diff, and the ledger read
 * was pure waste on a hot tool path.
 *
 * @param ctx - the plugin context.
 * @param options - `cwd` to view the catalog from; defaults to the workspace.
 * @returns `{ skills, complete, debug, cwd }`, plus `error` when there is no skills service.
 */
async function snapshotMergedSkills(ctx, options = {}) {
  let cwd = typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : undefined
  if (cwd === undefined) {
    cwd = process.cwd()
    try {
      const directory = ctx.get('workingDirectory')?.defaultDirectory
      if (typeof directory === 'string' && directory.length > 0) cwd = directory
    } catch {
      // No working-directory service: process.cwd() stays the view root.
    }
  }

  const skills = ctx.get('skills')
  if (skills === undefined) {
    return { cwd, skills: [], complete: false, debug: [], error: 'the skills service is not mounted in this composition' }
  }

  let agent
  let roots = []
  try {
    const agents = ctx.get('agents')
    roots = agents?.roots?.() ?? []
    agent = roots[0] ?? agents?.list?.()[0]
  } catch {
    agent = undefined
  }

  const read = async (scope) => {
    const snapshot = await skills.snapshot(scope === undefined ? { cwd } : { cwd, scope })
    return {
      complete: snapshot?.complete === true,
      skills: (snapshot?.skills ?? []).map(summarize),
    }
  }
  // A scoped read merges that scope's chain, which is what a session sees; an
  // unscoped read covers the global layer. Neither is a superset of the other
  // (a preset layer carries bundled skills, the global layer carries user
  // roots), so the result is the union with the scoped entry winning.
  const merged = new Map()
  let complete = true
  const debug = []

  try {
    const global = await read(undefined)
    complete = complete && global.complete
    for (const skill of global.skills) merged.set(skill.name, skill)
    debug.push({ layer: 'global', count: global.skills.length })
  } catch (error) {
    complete = false
    debug.push({ layer: 'global', error: String(error?.message ?? error) })
  }

  const scopes = roots.length > 0 ? roots.slice(0, 4) : agent === undefined ? [] : [agent]
  for (const scopeOwner of scopes) {
    const label = String(scopeOwner.id ?? '?')
    let preset = ''
    try {
      preset = String(ctx.get('agentPresets')?.composedPreset?.(scopeOwner.ctx) ?? '')
    } catch {
      preset = ''
    }

    // An agent context is not a scope key; `acquireScope(presetId)` is the
    // sanctioned way to obtain the layer chain a preset contributes.
    let key
    try {
      key = await acquireScope(ctx, preset)
    } catch (error) {
      debug.push({ layer: 'agent', id: label, preset, error: String(error?.message ?? error) })
      continue
    }
    if (key === undefined) {
      debug.push({ layer: 'agent', id: label, preset, error: 'no scope key' })
      continue
    }

    try {
      const scoped = await read(key)
      complete = complete && scoped.complete
      for (const skill of scoped.skills) merged.set(skill.name, skill)
      debug.push({ layer: 'preset', id: label, preset, count: scoped.skills.length })
    } catch (error) {
      complete = false
      debug.push({ layer: 'preset', id: label, preset, error: String(error?.message ?? error) })
    }
  }

  return {
    cwd,
    complete,
    debug,
    skills: [...merged.values()].sort((left, right) => left.name.localeCompare(right.name)),
  }
}

/**
 * Snapshot the effective catalog for the panel.
 *
 * @param ctx - the plugin context.
 * @returns the payload the panel renders.
 */
export async function catalogPayload(ctx, options = {}) {
  const snapshot = await snapshotMergedSkills(ctx, { cwd: options.cwd })
  const { cwd } = snapshot
  if (snapshot.error !== undefined) {
    return { ok: false, error: snapshot.error, cwd, skills: [] }
  }
  const { complete, debug } = snapshot
  const projectRoot = await projectSkillsRoot(cwd)
  const list = snapshot.skills

  // Maintenance state rides along with the catalog: which skills are used, which
  // are being patched hard and read rarely, which are pinned or locked. The
  // panel becomes a window into the library instead of a plain list, and the
  // answer to "what should I retire" is visible without asking an agent.
  const usage = new Map()
  try {
    for (const root of [projectRoot, options.userRoot]) {
      if (typeof root !== 'string' || root === '') continue
      // The panel can be the first reader after a project skill appears; apply
      // the same provenance policy here so the badge never disagrees with the
      // tool. It is idempotent and only writes when an origin is missing.
      try {
        await reconcileUsage(root, {
          autoManageSkills: options.autoManageSkills === true,
          userOwnedSkills: options.userOwnedSkills,
        })
      } catch {
        // a read-only root must not break the panel
      }
      const map = await readUsageFile(root)
      for (const [name, entry] of Object.entries(map)) {
        if (!usage.has(name)) usage.set(name, entry)
      }
    }
  } catch {
    // stats are additive; a missing usage file must not break the panel
  }
  const enriched = list.map((skill) => {
    const entry = usage.get(skill.name)
    if (entry === undefined) return skill
    return {
      ...skill,
      stats: {
        useCount: entry.use_count ?? 0,
        patchCount: entry.patch_count ?? 0,
        cleanUses: entry.clean_uses ?? 0,
        frictionUses: entry.friction_uses ?? 0,
        frictionSince: entry.friction_since_auto_patch ?? 0,
        lastUsedAt: entry.last_used_at ?? null,
        lastPatchedAt: entry.last_patched_at ?? null,
        state: lifecycleState(entry, {
          staleDays: options.staleDays,
          archiveDays: options.archiveDays,
        }),
        pinned: entry.pinned === true,
        locked: entry.locked === true,
        origin: typeof entry.origin === 'string' ? entry.origin : undefined,
      },
    }
  })

  // The panel is also the control surface: pending approvals, recent ledger
  // entries, and today's token spend ride along with the catalog so one GET is
  // still the whole picture.
  const stateRoots = []
  for (const root of [projectRoot, options.userRoot]) {
    if (typeof root === 'string' && root !== '' && !stateRoots.includes(root)) stateRoots.push(root)
  }
  const pending = []
  const recent = []
  for (const root of stateRoots) {
    try {
      for (const record of await listPending(root)) {
        // Send a bounded diff, never the whole before/after bodies: a proposal
        // can be a 1 MB rewrite, and the panel only needs the changed block.
        const { before, after, ...rest } = record
        pending.push({ ...rest, root, diff: pendingDiff(before, after) })
      }
    } catch {
      // an unreadable pending directory must not hide the catalog
    }
    try {
      const entries = await readLedger(root)
      const revertedBy = new Map()
      for (const entry of entries) {
        if (entry.kind === 'rollback' && typeof entry.revertOf === 'string') revertedBy.set(entry.revertOf, entry.id)
      }
      // Rollback rows are audit, not actions. Skip them entirely and show the
      // newest real changes; otherwise a pile of repeated undo clicks crowds
      // every actionable entry out of the panel.
      const shown = []
      for (let index = entries.length - 1; index >= 0 && shown.length < 10; index -= 1) {
        const entry = entries[index]
        if (entry.kind === 'rollback') continue
        shown.push({ ...entry, root, reverted: revertedBy.get(entry.id) })
      }
      recent.push(...shown)
    } catch {
      // ledger is additive
    }
  }
  pending.sort((left, right) => String(right.at).localeCompare(String(left.at)))
  recent.sort((left, right) => String(right.at).localeCompare(String(left.at)))
  const pendingCount = new Map()
  for (const record of pending) pendingCount.set(record.skill, (pendingCount.get(record.skill) ?? 0) + 1)
  for (const skill of enriched) {
    const count = pendingCount.get(skill.name)
    if (count !== undefined) skill.pending = count
  }
  let budget
  try {
    budget = await budgetStatus(options.userRoot ?? stateRoots[0], { limit: options.dailyTokenBudget })
  } catch {
    budget = undefined
  }

  // Archived bundles are out of the catalog but not gone. Listing them here is
  // what makes the panel's "archive" button a reversible move instead of a
  // one-way trip that only a chat message could undo.
  const archive = []
  for (const root of stateRoots) {
    try {
      for (const bundle of await listArchived(root)) {
        archive.push({ name: bundle, bundle, root, scope: root === projectRoot ? 'project' : 'user' })
      }
    } catch {
      // an unreadable .archive must not hide the catalog
    }
  }
  archive.sort((left, right) => left.name.localeCompare(right.name))

  // The newest background report, so the panel can answer "what did the last
  // review or curator pass actually say" without opening a shell.
  const reports = await latestReports(options.userRoot ?? stateRoots[0])

  return {
    ok: true,
    cwd,
    scoped: debug.some((layer) => layer.layer === 'preset'),
    complete,
    skills: enriched,
    pending,
    recent,
    budget,
    archive,
    reports,
    controls: {
      staging: options.staging !== false,
      stageUseCount: options.stageUseCount,
      userRoot: options.userRoot,
      projectRoot,
      userOwnedSkills: options.userOwnedSkills ?? [],
    },
    debug,
  }
}

/**
 * Read the newest background reports for the panel.
 *
 * Both halves live under `.curator/`: session reviews as `session-review-*.md`,
 * the curator as `report-*.md` plus `state.json`. Only metadata plus the newest
 * review body is returned — enough for a preview card, not so much that a
 * panel refresh copies the whole report history over the wire.
 *
 * @param root - the skills root that holds `.curator`.
 * @returns `{ review: { items, latest }, curator: { lastRunAt, lastReport, ... } }`.
 */
async function latestReports(root) {
  const result = { review: { items: [], latest: undefined }, curator: undefined }
  if (typeof root !== 'string' || root === '') return result
  const directory = join(root, '.curator')
  try {
    const names = (await readdir(directory)).filter((name) => /^session-review-.+\.md$/u.test(name)).sort()
    const items = []
    for (const name of names.slice(-5).reverse()) {
      let at
      try {
        at = (await stat(join(directory, name))).mtime.toISOString()
      } catch {
        at = undefined
      }
      items.push({ name, at })
    }
    result.review.items = items
    const newest = names.at(-1)
    if (newest !== undefined) {
      const text = await readFile(join(directory, newest), 'utf8')
      result.review.latest = {
        name: newest,
        at: items.find((item) => item.name === newest)?.at,
        text: text.slice(0, 20_000),
        truncated: text.length > 20_000,
      }
    }
  } catch {
    // no review history yet
  }
  try {
    const parsed = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8'))
    if (parsed !== null && typeof parsed === 'object') {
      result.curator = {
        lastRunAt: typeof parsed.lastRunAt === 'number' ? new Date(parsed.lastRunAt).toISOString() : undefined,
        lastReport: typeof parsed.lastReport === 'string' ? parsed.lastReport : undefined,
        lastMaintenance: typeof parsed.lastMaintenance === 'string' ? parsed.lastMaintenance : undefined,
        lastError: typeof parsed.lastError === 'string' ? parsed.lastError : undefined,
      }
    }
  } catch {
    // the schedule has never written its state
  }
  return result
}

/**
 * Skills the session can see that live outside the writable roots.
 *
 * `listBundles` only walks the two writable roots, so built-in and preset skills
 * (bundled `dsh-doc`, `office-*`, preset toolkits) are invisible to both `list`
 * and the create duplicate check. A reviewer that cannot see them will happily
 * recreate a wheel the catalog already carries.
 *
 * @param ctx - the plugin context.
 * @param cwd - the workspace whose layer chain feeds the read.
 * @returns `{ name, description }` for read-only skills, or `[]` when the
 * skills service is unavailable.
 */
export async function readOnlySkills(ctx, cwd) {
  try {
    const snapshot = await snapshotMergedSkills(ctx, { cwd })
    if (snapshot.error !== undefined) return []
    return snapshot.skills
      .filter((skill) => skill?.source !== 'user-dsh' && skill?.source !== 'project-dsh')
      .map((skill) => ({ name: String(skill.name), description: String(skill.description ?? '') }))
  } catch {
    return []
  }
}

/** Answer one catalog GET; every failure is reported in-band so the panel can show it. */
export async function serveCatalog(ctx, req, res, options = {}) {
  const method = String(req?.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' })
    res.end('method not allowed')
    return
  }

  let status = 200
  let body
  try {
    body = JSON.stringify(await catalogPayload(ctx, options))
  } catch (error) {
    status = 500
    body = JSON.stringify({ ok: false, error: String(error?.message ?? error), skills: [] })
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(method === 'HEAD' ? undefined : body)
}

