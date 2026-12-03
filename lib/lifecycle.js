/**
 * Deterministic skill lifecycle — the zero-token half of library maintenance.
 *
 * Every automated pass that fires on a timer eventually deletes the wrong thing
 * or renames the library while nobody is looking. The cure is not a better
 * prompt: it is to make the common decisions mechanical, reversible, and
 * observable. A skill that has not been opened or edited for `archiveDays` moves
 * into `.archive/` (outside the discovered root, so it stops costing a catalog
 * line) and can be moved back with one action. Nothing here ever deletes.
 *
 * Only skills the agent owns are candidates. A user-owned skill is user data:
 * the date arithmetic may suggest it is idle, but it is not ours to retire
 * until a human hands it over with `adopt`.
 */

import { access, mkdir, readFile, readdir, rename } from 'node:fs/promises'
import { join } from 'node:path'

import { parseFrontmatter } from './skills.js'
import { idleDays, isArchivableOrigin, lifecycleState } from './usage.js'

/** Relative to the skills root; dot-prefixed, so discovery skips it. */
export const ARCHIVE_DIR = '.archive'

/**
 * List the skill bundles currently resting in the archive.
 * @param root - the skills root.
 * @returns bundle names, sorted.
 */
export async function listArchived(root) {
  let entries
  try {
    entries = await readdir(join(root, ARCHIVE_DIR), { withFileTypes: true })
  } catch {
    return []
  }
  const names = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    try {
      await access(join(root, ARCHIVE_DIR, entry.name, 'SKILL.md'))
      names.push(entry.name)
    } catch {
      // not a skill bundle
    }
  }
  return names.sort()
}

/**
 * Find the archived directory name for a catalog name.
 *
 * Discovery keys on the frontmatter `name`, so an imported or renamed bundle's
 * directory can differ from the name the catalog shows. Comparing directory
 * names alone would make exactly those skills unrestorable.
 *
 * @param root - the skills root.
 * @param name - the skill name as the catalog shows it.
 * @returns the archived directory name, or undefined.
 */
export async function findArchived(root, name) {
  for (const bundle of await listArchived(root)) {
    if (bundle === name) return bundle
    try {
      const text = await readFile(join(root, ARCHIVE_DIR, bundle, 'SKILL.md'), 'utf8')
      if (parseFrontmatter(text)?.name === name) return bundle
    } catch {
      // an unreadable archived bundle is not a match
    }
  }
  return undefined
}

/**
 * Decide, with no model call, what the lifecycle would do right now.
 *
 * The plan is separate from the move so `maintain --dry-run` and the curator's
 * findings can report the same decision the timer would apply.
 *
 * @param names - installed skill names.
 * @param usage - the usage map.
 * @param options - `now`, `staleDays`, `archiveDays`, `graceDays`.
 * @returns the archive candidates plus every row's state.
 */
export function lifecyclePlan(names, usage, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const staleDays = Number.isFinite(options.staleDays) ? options.staleDays : 14
  const archiveDays = Number.isFinite(options.archiveDays) ? options.archiveDays : 30
  const graceDays = Number.isFinite(options.graceDays) ? options.graceDays : 7
  const rows = []
  const candidates = []
  const graceSkipped = []

  for (const name of names) {
    const entry = usage[name] ?? {}
    const state = lifecycleState(entry, { now, staleDays, archiveDays })
    const idle = idleDays(entry, now)
    rows.push({ name, state, idleDays: idle, origin: entry.origin, pinned: entry.pinned === true, locked: entry.locked === true })
    if (state === 'archived') continue
    if (!isArchivableOrigin(entry)) continue
    if (entry.pinned === true || entry.locked === true) continue
    const created = Date.parse(String(entry.created_at ?? ''))
    const age = Number.isFinite(created) ? Math.floor((now - created) / 86_400_000) : 0
    if (age < graceDays) {
      graceSkipped.push(name)
      continue
    }
    if (archiveDays > 0 && idle >= archiveDays) candidates.push({ name, idleDays: idle })
  }

  return { rows, candidates, graceSkipped, stale: rows.filter((row) => row.state === 'stale') }
}

/**
 * Move one bundle into `.archive/`. Call inside the writer lane.
 * @param root - the skills root.
 * @param name - skill bundle name.
 * @returns the destination directory.
 */
export async function archiveSkill(root, name) {
  const archive = join(root, ARCHIVE_DIR)
  const from = join(root, name)
  const to = join(archive, name)
  await mkdir(archive, { recursive: true })
  try {
    await access(to)
    throw new Error(`a skill named "${name}" is already in ${archive}; restore or remove it first`)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await rename(from, to)
  return to
}

/**
 * Move one bundle back out of `.archive/`. Call inside the writer lane.
 * @param root - the skills root.
 * @param name - skill bundle name.
 * @returns the restored directory.
 */
export async function restoreArchivedSkill(root, name) {
  const from = join(root, ARCHIVE_DIR, name)
  const to = join(root, name)
  try {
    await access(from)
  } catch {
    throw new Error(`no archived skill named "${name}" under ${join(root, ARCHIVE_DIR)}`)
  }
  try {
    await access(to)
    throw new Error(`"${name}" already exists in ${root}; rename or remove the live copy before restoring the archived one`)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await rename(from, to)
  return to
}
