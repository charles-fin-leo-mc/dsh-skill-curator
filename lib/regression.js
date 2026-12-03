/**
 * Skill regression detection: "the automatic edit made this skill worse".
 *
 * Usage counts alone cannot see that. The signal this module reads is the
 * pairing of two facts that already exist:
 *
 *   - `.usage.json` records `friction_since_auto_patch`, incremented when a
 *     skill is loaded and then edited in the same session, and reset by the
 *     next automatic edit;
 *   - the ledger records which automatic edit produced that version.
 *
 * Two or more friction loads after one automatic edit is a concrete, testable
 * claim: "this edit did not survive contact with real work". The module does
 * not roll back by itself — a rollback is a human-scale decision — it names the
 * entry id that would undo exactly that edit.
 */

const AUTO_ACTORS = new Set(['review', 'curator'])
// Only a content edit can create a version whose effect is measurable. An
// archive/restore move changes the catalog, not the text a session loaded.
const AUTO_KINDS = new Set(['file'])

/** @param entry - one ledger record. @returns whether an automatic agent wrote it. */
function isAutomatic(entry) {
  return AUTO_ACTORS.has(entry?.actor) && AUTO_KINDS.has(entry?.kind)
}

/**
 * Find the skills whose current version came from an automatic edit and that
 * have since produced repeated friction.
 *
 * @param names - live skill names.
 * @param usage - the usage map.
 * @param ledger - ledger entries, oldest first.
 * @param options - `minimum` friction count (default 2) and `limit`.
 * @returns human-readable alert lines, worst first.
 */
export function regressionRows(names, usage, ledger, options = {}) {
  const minimum = Number.isFinite(options.minimum) && options.minimum > 0 ? Math.floor(options.minimum) : 2
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : 5

  const latestEdit = new Map()
  for (const entry of ledger ?? []) {
    if (!AUTO_KINDS.has(entry?.kind)) continue
    if (typeof entry.skill !== 'string' || entry.skill === '') continue
    latestEdit.set(entry.skill, entry)
  }

  const rows = []
  for (const name of names ?? []) {
    const friction = usage?.[name]?.friction_since_auto_patch ?? 0
    if (friction < minimum) continue
    const edit = latestEdit.get(name)
    // A human edit after the automatic one replaced the version under test;
    // attributing fresh friction to the older auto edit would be a false alarm.
    if (edit === undefined || !isAutomatic(edit)) continue
    rows.push({
      name,
      friction,
      entryId: edit.id,
      at: edit.at,
      line: `${name} — ${friction} friction load(s) since automatic ${edit.action} ${edit.id} at ${edit.at}; consider rollback entry=${edit.id}`,
    })
  }
  return rows.sort((left, right) => right.friction - left.friction).slice(0, limit)
}
