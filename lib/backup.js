/**
 * Snapshots of the skill library, taken before anything autonomous can edit it.
 *
 * A directory copy, not a tar archive: the library is small, a copy can be
 * inspected and restored with the same primitives that made it, and a corrupted
 * archive would only be discovered at the moment it was needed. hermes uses
 * tar.gz because it also has to move snapshots between machines; we do not.
 *
 * Restoring is staged rather than copy-into-place. The first version deleted the
 * live tree and then copied the snapshot in, which left the library empty for
 * the duration of a full copy (discovery runs between steps, so a concurrent
 * session observes "no skills") and left half a library behind if the copy
 * failed. Now the snapshot is materialized beside the library first, the live
 * directories are swapped out by rename, and a failed swap puts them back.
 */

import { access, cp, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** Relative to the skills root. */
export const BACKUP_DIR = join('.curator', 'backups')

/** Staging and trash live outside `backups`, so they are never mistaken for snapshots. */
export const WORK_DIR = join('.curator', 'work')

/** How many snapshots to keep; oldest are dropped first. */
export const DEFAULT_KEEP = 5

/**
 * Snapshot pools, distinguished by the directory-name prefix.
 *
 * One shared pool was a real failure: an automatic review snapshots before every
 * pass, so a week of session reviews silently pruned away the curator's own
 * pre-change snapshots — the copies that actually cover a bulk edit. Each reason
 * now has its own retention count, in one flat directory, so existing snapshot
 * names (and `rollback <snapshot>`) keep working.
 */
const POOLS = ['review', 'curator', 'rollback']

/** @param name - a snapshot directory name. @returns its pool. */
function poolOf(name) {
  for (const pool of POOLS) if (name.startsWith(`${pool}-`)) return pool
  return 'manual'
}

/**
 * Order snapshots by the timestamp inside the name, not by the whole string.
 *
 * Pool prefixes are not timestamp-like: in plain lexicographic order every
 * `rollback-...` sorts after every unprefixed snapshot, so a months-old rollback
 * copy looked like the newest snapshot and a bare `rollback` restored it.
 *
 * @param name - a snapshot directory name, with or without a pool prefix.
 * @returns epoch millis, or 0 when the name carries no parseable timestamp.
 */
export function snapshotTime(name) {
  const stripped = String(name ?? '').replace(/^(?:review|curator|rollback)-/u, '')
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/u.exec(stripped)
  if (match === null) return 0
  const at = Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${match[7]}Z`)
  return Number.isFinite(at) ? at : 0
}

/** Oldest first; equal timestamps fall back to the name for a stable order. */
function bySnapshotAge(left, right) {
  return snapshotTime(left) - snapshotTime(right) || left.localeCompare(right)
}

/**
 * Copy every skill bundle into a timestamped snapshot directory.
 *
 * Dot-directories are skipped: `.curator` is where snapshots live, and any other
 * dot entry is not a bundle the loader would read.
 *
 * @param root - the skills root.
 * @param options - how many to keep, an optional reason recorded in the name,
 *   the pool whose retention it consumes, and snapshots that must survive
 *   pruning.
 * @returns the snapshot path.
 */
export async function snapshotSkills(root, options = {}) {
  const keep = Number.isFinite(options.keep) ? options.keep : DEFAULT_KEEP
  const backups = join(root, BACKUP_DIR)
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const label = options.reason === undefined ? '' : `-${String(options.reason).replace(/[^a-z0-9-]+/giu, '-').slice(0, 40)}`
  const pool = POOLS.includes(options.pool) ? options.pool : 'manual'
  const prefix = pool === 'manual' ? '' : `${pool}-`
  const target = join(backups, `${prefix}${stamp}${label}`)

  await mkdir(target, { recursive: true })
  let entries = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    await cp(join(root, entry.name), join(target, entry.name), { recursive: true })
  }

  const protect = [target, ...(options.protect ?? [])]
  await pruneSnapshots(root, keep, protect)
  return target
}

/**
 * Keep the newest `keep` snapshots, never a protected one.
 * @param root - the skills root.
 * @param keep - how many to keep.
 * @param protect - snapshot paths that must survive regardless of age.
 */
async function pruneSnapshots(root, keep, protect = []) {
  const backups = join(root, BACKUP_DIR)
  let names = []
  try {
    names = (await readdir(backups, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(bySnapshotAge)
  } catch {
    return
  }
  const kept = new Set(protect)
  const byPool = new Map()
  for (const name of names) {
    const pool = poolOf(name)
    const list = byPool.get(pool) ?? []
    list.push(name)
    byPool.set(pool, list)
  }
  for (const list of byPool.values()) {
    const doomed = list.slice(0, Math.max(0, list.length - keep))
    for (const name of doomed) {
      const path = join(backups, name)
      if (kept.has(path)) continue
      try {
        await rm(path, { recursive: true, force: true })
      } catch {
        // a snapshot that cannot be pruned is not worth failing over
      }
    }
  }
}

/**
 * List snapshots, oldest first.
 * @param root - the skills root.
 * @returns snapshot directory names.
 */
export async function listSnapshots(root) {
  try {
    return (await readdir(join(root, BACKUP_DIR), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(bySnapshotAge)
  } catch {
    return []
  }
}

/** One directory name at the skills root, when it is a live skill bundle. */
async function liveBundles(root) {
  let entries = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name)
}

/**
 * Put a snapshot back.
 *
 * The current tree is snapshotted first, so a restore is itself reversible —
 * the same promise hermes makes when it rolls back. The snapshot being restored
 * is protected from the pruning that the safety copy would otherwise trigger;
 * without that, restoring an old snapshot deleted it on the way in.
 *
 * A restore is a whole-tree replacement, not a merge: a skill created after the
 * snapshot disappears, one deleted after it comes back.
 *
 * @param root - the skills root.
 * @param options - which snapshot (newest by default) and how many to keep.
 * @returns the snapshot name restored, the safety snapshot, and both name lists.
 */
export async function restoreSnapshot(root, options = {}) {
  const names = await listSnapshots(root)
  if (names.length === 0) {
    throw new Error(`no snapshots under ${join(root, BACKUP_DIR)}; nothing to restore`)
  }
  const chosen = options.snapshot === undefined ? names[names.length - 1] : options.snapshot
  if (!names.includes(chosen)) {
    throw new Error(`no snapshot named ${JSON.stringify(chosen)}; available: ${names.join(', ')}`)
  }

  const source = join(root, BACKUP_DIR, chosen)
  const keep = Number.isFinite(options.keep) ? options.keep : DEFAULT_KEEP
  const safety = await snapshotSkills(root, {
    keep,
    pool: 'rollback',
    reason: `pre-rollback-to-${chosen}`,
    protect: [source],
  })

  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const staging = join(root, WORK_DIR, `staging-${stamp}`)
  const trash = join(root, WORK_DIR, `trash-${stamp}`)

  // 1. Materialize the snapshot next to the library. The live tree is untouched;
  //    a failure here costs only the staging copy.
  const restored = []
  try {
    await mkdir(staging, { recursive: true })
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      await cp(join(source, entry.name), join(staging, entry.name), { recursive: true })
      restored.push(entry.name)
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }

  // 2. Swap by rename. Each step is atomic per directory, so the window in which
  //    a bundle is absent lasts as long as one rename rather than one full copy.
  await mkdir(trash, { recursive: true })
  const replaced = await liveBundles(root)
  const movedIn = []
  try {
    for (const name of replaced) await rename(join(root, name), join(trash, name))
    for (const name of restored) {
      await rename(join(staging, name), join(root, name))
      movedIn.push(name)
    }
  } catch (error) {
    // 3. Put the previous tree back before reporting the failure. Moving the old
    //    bundles out is reversible until the trash is deleted.
    for (const name of movedIn) {
      try {
        await rm(join(root, name), { recursive: true, force: true })
      } catch {
        // already absent
      }
    }
    for (const name of replaced) {
      try {
        await access(join(trash, name))
        await rename(join(trash, name), join(root, name))
      } catch {
        // best effort: the safety snapshot still holds this bundle
      }
    }
    await rm(staging, { recursive: true, force: true })
    await rm(trash, { recursive: true, force: true })
    throw error
  }

  await rm(staging, { recursive: true, force: true })
  await rm(trash, { recursive: true, force: true })
  return { restored: chosen, safety, skills: restored, replaced }
}
