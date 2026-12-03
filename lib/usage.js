/**
 * Usage telemetry, in the shape hermes-agent's `.usage.json` established.
 *
 * The point is not statistics: it is knowing which skills earn their catalog
 * line, which ones are drifting under repeated patches, and which ones have
 * stopped being opened at all. None of those questions is answerable from the
 * filesystem alone, because a skill that is read leaves no trace in its own
 * directory.
 *
 * Kept as plain state transforms with no I/O: the caller owns durability and
 * serialization, and this stays testable without a filesystem.
 */

/** Origins recorded on create, so the curator can tell what it may manage. */
export const ORIGIN_AGENT_REVIEW = 'agent-review'
export const ORIGIN_AGENT_CHAT = 'agent-chat'
/**
 * Retired origin. Old usage files still carry it, and it means the same thing
 * as `agent-chat`; reconciliation rewrites it so the panel never has to explain
 * a third managed state.
 */
export const ORIGIN_AGENT_MANAGED = 'agent-managed'
/** A user-owned or external skill a human explicitly handed to the agent. */
export const ORIGIN_ADOPTED = 'adopted'
/** Explicit "this is the user's, not the agent's" marker. */
export const ORIGIN_USER = 'user'

/** Origins that mean "the agent owns this skill"; only these are lifecycle-managed. */
const PLUGIN_ORIGINS = new Set([ORIGIN_AGENT_REVIEW, ORIGIN_AGENT_CHAT, ORIGIN_AGENT_MANAGED, ORIGIN_ADOPTED])

/** Per-skill record. Unknown fields are preserved, like hermes' own file. */
export function newRecord(now, origin) {
  return {
    use_count: 0,
    // `patch_count` counts edits to an existing skill. A create is not a patch:
    // treating it as one made every self-created skill look "already patched",
    // which silently disabled the "loaded but never patched" signal forever.
    patch_count: 0,
    write_count: 0,
    // Outcome signals, not just activity:
    //   clean_uses    — loaded in a session that ended without editing it;
    //   friction_uses — loaded, then edited in that same session (the load
    //                   was stale, misleading, or incomplete).
    // A skill can be loaded ten times and still be harmful; these are the two
    // numbers that separate "used" from "worked".
    clean_uses: 0,
    friction_uses: 0,
    created_at: new Date(now).toISOString(),
    last_used_at: null,
    last_patched_at: null,
    last_written_at: null,
    ...(typeof origin === 'string' && origin !== '' ? { origin } : {}),
  }
}

/**
 * One entry, created on first touch.
 * @param usage - the whole usage map.
 * @param name - skill name.
 * @param now - epoch millis.
 * @returns the entry, already inserted.
 */
function entryFor(usage, name, now) {
  const existing = usage[name]
  if (existing !== undefined && typeof existing === 'object') return existing
  const created = newRecord(now)
  usage[name] = created
  return created
}

/**
 * The skill was loaded into a session.
 * @param usage - the whole usage map, mutated.
 * @param name - skill name.
 * @param now - epoch millis.
 */
export function bumpUse(usage, name, now) {
  const entry = entryFor(usage, name, now)
  entry.use_count = (entry.use_count ?? 0) + 1
  entry.last_used_at = new Date(now).toISOString()
}

/**
 * The skill's file was written through this plugin.
 *
 * A create records origin and the write, never a patch. That distinction is the
 * whole point of the maintenance report: "created, then loaded, never improved"
 * is the row a curator should act on.
 *
 * @param usage - the whole usage map, mutated.
 * @param name - skill name.
 * @param now - epoch millis.
 * @param created - true when the write was a create.
 * @param options - `origin` for a create; `origin` is only filled when absent.
 */
export function bumpPatch(usage, name, now, created = false, options = {}) {
  const entry = entryFor(usage, name, now)
  const stamp = new Date(now).toISOString()
  entry.write_count = (entry.write_count ?? 0) + 1
  entry.last_written_at = stamp
  if (created) {
    if (typeof options.origin === 'string' && options.origin !== '') entry.origin = options.origin
    return
  }
  entry.patch_count = (entry.patch_count ?? 0) + 1
  entry.last_patched_at = stamp
  // A manual/foreground edit is real activity; an automatic one is not. The
  // timestamps are kept apart so `idleDays` can age out a skill the background
  // curator keeps repatching instead of letting each pass reset the clock.
  const automatic = options.actor === 'review' || options.actor === 'curator'
  if (automatic) {
    entry.auto_patch_count = (entry.auto_patch_count ?? 0) + 1
    entry.last_auto_patch_at = stamp
  } else {
    entry.last_manual_patch_at = stamp
  }
  // Every content edit starts a new version, so friction before it must not be
  // attributed to the version that follows. Automatic edits additionally mark
  // themselves: the regression detector only alerts when the newest version was
  // written by an automatic pass.
  entry.friction_since_auto_patch = 0
}

/**
 * The skill was loaded and the session ended without editing it.
 * @param usage - the whole usage map, mutated.
 * @param name - skill name.
 * @param now - epoch millis.
 * @param options - `count`: 1 per session in which it was loaded (default 1).
 */
export function bumpCleanUse(usage, name, now, options = {}) {
  const entry = entryFor(usage, name, now)
  const count = Number.isFinite(options.count) && options.count > 0 ? Math.floor(options.count) : 1
  entry.clean_uses = (entry.clean_uses ?? 0) + count
  entry.last_clean_at = new Date(now).toISOString()
}

/**
 * The skill was loaded and then edited in the same session.
 * @param usage - the whole usage map, mutated.
 * @param name - skill name.
 * @param now - epoch millis.
 */
export function bumpFriction(usage, name, now) {
  const entry = entryFor(usage, name, now)
  entry.friction_uses = (entry.friction_uses ?? 0) + 1
  entry.friction_since_auto_patch = (entry.friction_since_auto_patch ?? 0) + 1
  entry.last_friction_at = new Date(now).toISOString()
}

/** Drop records whose skill no longer exists, so deleted skills stop counting. */
export function pruneUsage(usage, liveNames) {
  const live = new Set(liveNames)
  for (const name of Object.keys(usage)) if (!live.has(name)) delete usage[name]
}

/**
 * The newest moment this skill did something worth dating.
 *
 * Only signals a human or a foreground session produced count: a load, a
 * manual edit, or the skill's creation. An automatic patch is deliberately
 * excluded — otherwise `idleDays` resets on every background pass and a skill
 * that was never loaded is never stale, never archived, and never reviewed as
 * dead weight. Legacy rows have no `last_manual_patch_at`; for those a patch
 * counts unless it is provably the newest automatic one.
 *
 * @param entry - one usage record.
 * @returns epoch millis, or 0 when nothing is recorded.
 */
export function lastActivity(entry) {
  const stamps = [entry?.last_used_at, entry?.last_manual_patch_at, entry?.created_at]
  const patched = Date.parse(String(entry?.last_patched_at ?? ''))
  const automatic = Date.parse(String(entry?.last_auto_patch_at ?? ''))
  if (Number.isFinite(patched) && !(Number.isFinite(automatic) && automatic === patched)) {
    stamps.push(entry.last_patched_at)
  }
  let newest = 0
  for (const stamp of stamps) {
    const at = Date.parse(String(stamp ?? ''))
    if (Number.isFinite(at) && at > newest) newest = at
  }
  return newest
}

/**
 * Whole days since the newest recorded activity.
 * @param entry - one usage record.
 * @param now - epoch millis.
 * @returns whole days; 0 when there is no usable date.
 */
export function idleDays(entry, now = Date.now()) {
  const last = lastActivity(entry)
  if (last <= 0) return 0
  return Math.max(0, Math.floor((now - last) / 86_400_000))
}

/**
 * Where a skill sits in the deterministic lifecycle.
 *
 * This is recomputed from timestamps rather than trusted from a stored flag, so
 * a manual edit of the usage file cannot strand a skill in a state its own dates
 * contradict. `archived_at` is the exception: it records a move that already
 * happened, so it wins until a restore clears it.
 *
 * @param entry - one usage record (may be empty).
 * @param options - `now`, `staleDays`, `archiveDays`.
 * @returns 'archived' | 'stale' | 'active'.
 */
export function lifecycleState(entry, options = {}) {
  if (entry?.archived_at !== undefined && entry?.archived_at !== null) return 'archived'
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const staleDays = Number.isFinite(options.staleDays) ? options.staleDays : 14
  const archiveDays = Number.isFinite(options.archiveDays) ? options.archiveDays : 30
  const idle = idleDays(entry, now)
  if (archiveDays > 0 && idle >= archiveDays) return 'stale'
  if (staleDays > 0 && idle >= staleDays) return 'stale'
  return 'active'
}

/** Whether the curator may manage this record under its configured scope. */
export function isManagedOrigin(entry, manage = 'plugin') {
  if (manage === 'all') return true
  return PLUGIN_ORIGINS.has(entry?.origin)
}

/** Whether the lifecycle pass may archive this record. */
export function isArchivableOrigin(entry) {
  // There is one managed class (agent-created), so approval, curation, and the
  // lifecycle cannot disagree about which skills they may act on.
  return PLUGIN_ORIGINS.has(entry?.origin)
}

/**
 * Rows the maintenance report should name first: edited hard, loaded barely.
 * @param names - installed skill names.
 * @param usage - the usage map.
 * @param options - `minPatches`, `maxUses`, `limit`.
 * @returns worst offenders first.
 */
export function churnRows(names, usage, options = {}) {
  const minPatches = Number.isFinite(options.minPatches) ? options.minPatches : 8
  const maxUses = Number.isFinite(options.maxUses) ? options.maxUses : 2
  const limit = Number.isFinite(options.limit) ? options.limit : 5
  return names
    .map((name) => {
      const entry = usage[name] ?? {}
      return { name, uses: entry.use_count ?? 0, patches: entry.patch_count ?? 0 }
    })
    .filter((row) => row.patches >= minPatches && row.uses <= maxUses)
    .sort((left, right) => right.patches - left.patches)
    .slice(0, limit)
}

/**
 * One line per skill, least recently used first.
 *
 * The ordering is the deliverable: a table sorted by name hides exactly the
 * ones that stopped being used, which are the only rows worth acting on.
 *
 * @param names - installed skill names.
 * @param usage - the usage map.
 * @param options - `limit`, `now`, `staleDays`, `archiveDays`.
 * @returns report lines.
 */
export function usageReport(names, usage, options = {}) {
  const limit = Number.isFinite(options.limit) ? options.limit : 12
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const staleDays = Number.isFinite(options.staleDays) ? options.staleDays : 14
  const archiveDays = Number.isFinite(options.archiveDays) ? options.archiveDays : 30
  const rows = names.map((name) => {
    const entry = usage[name] ?? {}
    return {
      name,
      uses: entry.use_count ?? 0,
      patches: entry.patch_count ?? 0,
      // Total writes, including creates. Older records predate this field, so
      // `patch_count` is the fallback for "was this ever authored".
      writes: entry.write_count ?? 0,
      clean: entry.clean_uses ?? 0,
      friction: entry.friction_uses ?? 0,
      frictionSince: entry.friction_since_auto_patch ?? 0,
      lastFriction: entry.last_friction_at ?? null,
      created: entry.created_at ?? null,
      lastUsed: entry.last_used_at ?? null,
      lastPatched: entry.last_patched_at ?? null,
      idle: idleDays(entry, now),
      state: lifecycleState(entry, { now, staleDays, archiveDays }),
      pinned: entry.pinned === true,
      locked: entry.locked === true,
      origin: entry.origin,
    }
  })

  const authored = (row) => row.writes > 0 || row.patches > 0
  const neverUsed = rows.filter((row) => row.uses === 0 && !authored(row))
  const writtenNotLoaded = rows.filter((row) => row.uses === 0 && authored(row))
  const loaded = rows.filter((row) => row.uses > 0)
  const loadedNeverPatched = loaded.filter((row) => row.patches === 0)
  const locked = rows.filter((row) => row.locked)
  const pinned = rows.filter((row) => row.pinned)
  const stale = rows.filter((row) => row.state === 'stale')
  const friction = rows.filter((row) => row.friction > 0)

  const lines = []
  lines.push(
    `${rows.length} skill(s): ${loaded.length} loaded at least once, ${writtenNotLoaded.length} written but never loaded, ${neverUsed.length} untouched.`,
  )
  const cleanTotal = rows.reduce((sum, row) => sum + row.clean, 0)
  const frictionTotal = rows.reduce((sum, row) => sum + row.friction, 0)
  if (cleanTotal > 0 || frictionTotal > 0) {
    lines.push(`Outcome signals: ${cleanTotal} clean load(s), ${frictionTotal} friction load(s) (edited in the same session).`)
  }
  if (locked.length > 0) lines.push(`Locked (agent tools refuse to change these): ${locked.map((row) => row.name).join(', ')}`)
  if (pinned.length > 0) lines.push(`Pinned (protected from delete/archive): ${pinned.map((row) => row.name).join(', ')}`)
  if (stale.length > 0) lines.push(`Stale (\u2265${staleDays}d without activity): ${stale.map((row) => `${row.name} ${row.idle}d`).join(', ')}`)

  const byRecency = [...loaded].sort((left, right) => String(left.lastUsed).localeCompare(String(right.lastUsed)))
  for (const row of byRecency.slice(0, limit)) {
    const outcome = row.clean > 0 || row.friction > 0 ? `, ${row.clean} clean/${row.friction} friction` : ''
    lines.push(
      `- ${row.name}: ${row.uses} load(s), last ${row.lastUsed ?? 'unknown'}, ${row.patches} patch(es), idle ${row.idle}d${outcome}`,
    )
  }
  if (byRecency.length > limit) lines.push(`...and ${byRecency.length - limit} more loaded skill(s)`)

  if (friction.length > 0) {
    lines.push(
      '',
      `Friction (loaded, then edited in the same session): ${friction
        .sort((left, right) => right.friction - left.friction)
        .slice(0, 6)
        .map((row) => `${row.name} (${row.friction}${row.frictionSince > 0 ? `, ${row.frictionSince} since the last auto-patch` : ''})`)
        .join(', ')}`,
      'A load that needed an immediate patch was stale or misleading: fix the one sentence that missed, and check whether an automatic edit caused the drift.',
    )
  }

  if (Array.isArray(options.regressions) && options.regressions.length > 0) {
    lines.push('', 'Possible regressions (repeated friction after an automatic edit):')
    for (const row of options.regressions) lines.push(`Possible regression: ${row}`)
    lines.push('Undo the named automatic edit with action=rollback entry=<id>; the ledger keeps the exact before/after.')
  }

  const churn = churnRows(rows.map((row) => row.name), usage, { limit: 5 })
  if (churn.length > 0) {
    lines.push(
      '',
      `High churn, low use (${churn.length}): ${churn.map((row) => `${row.name} (${row.patches} patches / ${row.uses} loads)`).join(', ')}`,
      'These have been edited far more than they were read: consolidate them instead of appending another section, and say what the skill now owns in one sentence.',
    )
  }

  if (loadedNeverPatched.length > 0) {
    lines.push(
      '',
      `Loaded but never patched (${loadedNeverPatched.length}): ${loadedNeverPatched
        .map((row) => row.name)
        .join(', ')}`,
      'Either they are already right, or the load did not help — read one and decide; that is where improvement actually comes from.',
    )
  }

  if (writtenNotLoaded.length > 0) {
    lines.push(
      '',
      `Written but never loaded (${writtenNotLoaded.length}): ${writtenNotLoaded
        .map((row) => `${row.name} (${row.writes > 0 ? row.writes : row.patches} write(s))`)
        .join(', ')}`,
      'These cost a catalog line from the day they were created and have never paid it back: check the description, or delete.',
    )
  }

  if (neverUsed.length > 0) {
    lines.push(
      '',
      `Never loaded, never edited (${neverUsed.length}): ${neverUsed.map((row) => row.name).join(', ')}`,
      'Not proof of uselessness: the catalog is chosen from, so a skill can be right without ever being opened. Archive only what you can name as superseded.',
    )
  }

  return lines
}
