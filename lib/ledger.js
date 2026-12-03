/**
 * The change ledger — what happened, to which skill, and how to undo exactly
 * that one change.
 *
 * Whole-tree snapshots answer "put the library back", which is the wrong
 * question most of the time: undoing a bad edit to skill A must not also undo a
 * good edit to skill B. So every mutation this plugin performs appends one line
 * to `.curator/ledger/ledger.jsonl`, holding the content hashes and the blob
 * paths needed to reverse precisely that entry.
 *
 * Text changed through the tool is stored as content-addressed blobs. A deleted
 * bundle is copied whole into `trash/<entry-id>/` instead: a support file can be
 * binary, and a utf8 round-trip would quietly corrupt it.
 */

import { createHash, randomUUID } from 'node:crypto'
import { appendFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'

import { replaceFile } from './fsatomic.js'
import { mutateUsageFile } from './usagefile.js'

/** Relative to the skills root. */
export const LEDGER_DIR = join('.curator', 'ledger')
const LEDGER_FILE = join(LEDGER_DIR, 'ledger.jsonl')
const BLOB_DIR = join(LEDGER_DIR, 'blobs')
const TRASH_DIR = join(LEDGER_DIR, 'trash')

/**
 * The log is an audit trail, not an archive: hermes caps its ledger as well.
 * Oldest entries are trimmed first, and blobs / bundle copies that no surviving
 * entry references are removed in the same pass. `*-revert` directories are the
 * copies a create-rollback deliberately kept, so they are never collected.
 */
let ledgerMaxBytes = 5 * 1024 * 1024

/**
 * Set the ledger budget from plugin config.
 * @param options - `maxBytes`; non-positive disables trimming.
 */
export function configureLedger(options = {}) {
  if (Number.isFinite(options.maxBytes)) ledgerMaxBytes = options.maxBytes
}

/** Appends and trims run one at a time, so a trim never drops a fresh line. */
let lane = Promise.resolve()

function enqueue(task) {
  const run = lane.then(task, task)
  lane = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/** @param text - file contents. @returns the sha256 hex digest. */
export function hashText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** A ledger id: sortable, unique, and short enough to type. */
function newEntryId() {
  return `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
}

/** Root-relative, forward-slash path, so a ledger survives a move of the tree. */
function relativePath(root, path) {
  return relative(root, path).split('\\').join('/')
}

function absolutePath(root, rel) {
  return join(root, ...String(rel).split('/'))
}

/** Store one text blob under its content hash; storing twice is free. */
async function putBlob(root, text) {
  const hash = hashText(text)
  const rel = `${BLOB_DIR.split('\\').join('/')}/${hash}`
  const abs = join(root, ...rel.split('/'))
  try {
    await stat(abs)
    return { hash, blob: rel, bytes: Buffer.byteLength(text) }
  } catch {
    // not stored yet
  }
  await mkdir(dirname(abs), { recursive: true })
  await writeFile(abs, text, 'utf8')
  return { hash, blob: rel, bytes: Buffer.byteLength(text) }
}

/**
 * Append one entry to the log, then trim if the budget is exceeded.
 *
 * `entry` may be a factory: blob writes and bundle copies then happen inside the
 * same serialized lane as the append, so a concurrent trim can never collect
 * content whose entry has not been written yet.
 *
 * @param root - the skills root.
 * @param entry - the fields to record or a factory producing them; `id` and
 *   `at` are filled here when absent.
 * @returns the entry id.
 */
export async function appendLedgerEntry(root, entry) {
  const fields = typeof entry === 'function' ? entry : () => entry
  return enqueue(async () => {
    const prepared = await fields()
    const id = typeof prepared.id === 'string' && prepared.id !== '' ? prepared.id : newEntryId()
    const record = { id, at: new Date().toISOString(), ...prepared, id }
    await mkdir(join(root, LEDGER_DIR), { recursive: true })
    await appendFile(join(root, LEDGER_FILE), `${JSON.stringify(record)}\n`, 'utf8')
    await pruneLedger(root)
    return id
  })
}

/**
 * Keep the newest entries within the byte budget and drop what they no longer
 * reference.
 *
 * Trimming works from the tail: an audit trail is only useful if the most recent
 * changes survive. At least one entry is always kept, even if a single line is
 * larger than the budget.
 *
 * @param root - the skills root.
 */
async function pruneLedger(root) {
  if (!(ledgerMaxBytes > 0)) return
  const file = join(root, LEDGER_FILE)
  let size
  try {
    size = (await stat(file)).size
  } catch {
    return
  }
  if (size <= ledgerMaxBytes) return

  let lines = []
  try {
    lines = (await readFile(file, 'utf8')).split('\n').filter((line) => line.trim() !== '')
  } catch {
    return
  }
  const budget = Math.max(1, Math.floor(ledgerMaxBytes * 0.75))
  const kept = []
  let bytes = 0
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    const lineBytes = Buffer.byteLength(line) + 1
    if (kept.length > 0 && bytes + lineBytes > budget) break
    kept.push(line)
    bytes += lineBytes
  }
  kept.reverse()
  await replaceFile(file, kept.length === 0 ? '' : `${kept.join('\n')}\n`)
  await collectGarbage(root, kept)
}

/**
 * Remove blobs and bundle copies no surviving ledger entry references.
 * @param root - the skills root.
 * @param lines - the retained JSONL lines.
 */
async function collectGarbage(root, lines) {
  const blobs = new Set()
  const trashIds = new Set()
  for (const line of lines) {
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    for (const side of ['before', 'after']) {
      const blob = entry?.[side]?.blob
      if (typeof blob === 'string') blobs.add(blob)
    }
    if (entry?.kind === 'bundle-delete' && typeof entry.trash === 'string') {
      trashIds.add(entry.trash.split('/').at(-1))
    }
  }

  try {
    const names = await readdir(join(root, BLOB_DIR))
    for (const name of names) {
      const rel = `${BLOB_DIR.split('\\').join('/')}/${name}`
      if (blobs.has(rel)) continue
      await rm(join(root, BLOB_DIR, name), { force: true }).catch(() => {})
    }
  } catch {
    // no blob directory yet
  }

  try {
    const entries = await readdir(join(root, TRASH_DIR), { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      // `*-revert` holds the copy a create-rollback chose to preserve.
      if (entry.name.endsWith('-revert')) continue
      if (trashIds.has(entry.name)) continue
      await rm(join(root, TRASH_DIR, entry.name), { recursive: true, force: true }).catch(() => {})
    }
  } catch {
    // no trash directory yet
  }
}

/**
 * Record a single text file changing.
 *
 * @param root - the skills root.
 * @param info - actor, action, skill, and the absolute file path.
 * @param before - prior contents, or null when the file did not exist.
 * @param after - new contents, or null when the file was removed.
 * @returns the entry id.
 */
export async function recordFileChange(root, info, before, after) {
  return appendLedgerEntry(root, async () => ({
    actor: info.actor,
    action: info.action,
    skill: info.skill,
    kind: 'file',
    path: relativePath(root, info.file),
    before: before === null || before === undefined ? null : await putBlob(root, before),
    after: after === null || after === undefined ? null : await putBlob(root, after),
  }))
}

/**
 * Record a whole bundle being deleted, after copying it aside.
 *
 * @param root - the skills root.
 * @param info - actor, action, skill, and the absolute bundle directory.
 * @returns the entry id.
 */
export async function recordBundleRemoval(root, info) {
  return appendLedgerEntry(root, async () => {
    const id = newEntryId()
    const directoryName = basename(info.directory)
    const trash = `${TRASH_DIR.split('\\').join('/')}/${id}`
    const target = join(root, ...trash.split('/'), directoryName)
    await mkdir(dirname(target), { recursive: true })
    await cp(info.directory, target, { recursive: true })
    return {
      id,
      actor: info.actor,
      action: info.action,
      skill: info.skill,
      directory: directoryName,
      kind: 'bundle-delete',
      trash,
    }
  })
}

/**
 * Record a bundle this plugin created, so its creation is reversible.
 * @param root - the skills root.
 * @param info - actor, action, and skill name.
 * @returns the entry id.
 */
export async function recordBundleCreate(root, info) {
  return appendLedgerEntry(root, {
    actor: info.actor,
    action: info.action,
    skill: info.skill,
    kind: 'bundle-create',
    path: info.skill,
  })
}

/**
 * Record a bundle moving between the live root and the archive.
 * @param root - the skills root.
 * @param info - actor, action, skill, `from`, and `to` root-relative paths.
 * @returns the entry id.
 */
export async function recordBundleMove(root, info) {
  return appendLedgerEntry(root, {
    actor: info.actor,
    action: info.action,
    skill: info.skill,
    kind: 'bundle-move',
    from: info.from,
    to: info.to,
    ...(info.state === undefined
      ? {}
      : { stateBefore: info.state.before ?? {}, stateAfter: info.state.after ?? {} }),
  })
}

/**
 * Record a provenance / protection change (pin, lock, adopt).
 * @param root - the skills root.
 * @param info - actor, action, skill, and the before/after fields.
 * @returns the entry id.
 */
export async function recordStateChange(root, info) {
  return appendLedgerEntry(root, {
    actor: info.actor,
    action: info.action,
    skill: info.skill,
    kind: 'state',
    before: info.before ?? {},
    after: info.after ?? {},
  })
}

/**
 * Read every ledger entry, oldest first. A torn tail line is ignored.
 * @param root - the skills root.
 * @returns parsed entries.
 */
export async function readLedger(root) {
  let text = ''
  try {
    text = await readFile(join(root, LEDGER_FILE), 'utf8')
  } catch {
    return []
  }
  const entries = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const entry = JSON.parse(line)
      if (typeof entry?.id === 'string' && typeof entry?.kind === 'string') entries.push(entry)
    } catch {
      // a torn tail is not fatal
    }
  }
  return entries
}

/**
 * Find one entry by full id or unique prefix.
 * @param root - the skills root.
 * @param idOrPrefix - the id the caller was shown.
 * @returns the newest matching entry, or undefined.
 */
export async function findLedgerEntry(root, idOrPrefix) {
  const needle = String(idOrPrefix ?? '').trim()
  if (needle === '') return undefined
  const matches = (await readLedger(root)).filter((entry) => entry.id === needle || entry.id.startsWith(needle))
  return matches.at(-1)
}

/** The newest entries, newest first. */
export async function recentLedger(root, limit = 8) {
  return (await readLedger(root)).slice(-Math.max(1, limit)).reverse()
}

/**
 * Undo exactly one ledger entry.
 *
 * Refuses rather than guesses: a restored bundle never overwrites something
 * that now exists, and an entry that cannot be reversed (a state change whose
 * skill is gone) reports that instead of writing a half-restored tree.
 *
 * @param root - the skills root.
 * @param idOrPrefix - entry id (or unique prefix).
 * @returns the entry and a one-line description of what was reversed.
 */
export async function revertLedgerEntry(root, idOrPrefix) {
  const entry = await findLedgerEntry(root, idOrPrefix)
  if (entry === undefined) throw new Error(`no ledger entry matches ${JSON.stringify(idOrPrefix)}`)
  if (entry.kind === 'rollback') throw new Error('that entry is itself a rollback; pick the change it reversed')

  const entries = await readLedger(root)
  const existing = entries.find(
    (candidate) => candidate.kind === 'rollback' && candidate.revertOf === entry.id,
  )
  if (existing !== undefined) {
    throw new Error(`entry ${entry.id} was already reverted by ${existing.id}; the current state already reflects the before-state, so make a new change instead`)
  }

  // Reverting an old entry must not silently clobber a newer state change on the
  // same skill (adopt → unadopt → undo adopt was the concrete failure). Undo the
  // newest change first; the ledger is a stack per skill, not a random-access
  // time machine.
  if (typeof entry.skill === 'string' && entry.skill !== '') {
    const position = entries.findIndex((candidate) => candidate.id === entry.id)
    const later = entries
      .slice(position + 1)
      .filter((candidate) => candidate.kind !== 'rollback' && candidate.skill === entry.skill)
    if (later.length > 0) {
      throw new Error(
        `entry ${entry.id} is older than ${later.length} newer change(s) on "${entry.skill}" (latest: ${later.at(-1).id} ${later.at(-1).action}); undo the newest change first, or the older revert would overwrite it`,
      )
    }
  }

  let description
  switch (entry.kind) {
    case 'file': {
      const target = absolutePath(root, entry.path)
      if (entry.before === null || entry.before === undefined) {
        await rm(target, { force: true })
        description = `removed ${entry.path} back to its absent state`
      } else {
        const text = await readFile(absolutePath(root, entry.before.blob), 'utf8')
        await mkdir(dirname(target), { recursive: true })
        await replaceFile(target, text)
        description = `restored ${entry.path} to ${entry.before.hash.slice(0, 12)}`
      }
      break
    }
    case 'bundle-delete': {
      const directoryName = entry.directory ?? entry.skill
      const trash = join(absolutePath(root, entry.trash), directoryName)
      const target = join(root, directoryName)
      try {
        await stat(target)
        throw new Error(`"${directoryName}" exists again; remove or rename it before reverting the delete`)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      try {
        await stat(trash)
      } catch {
        throw new Error(`the ledger's copy of "${directoryName}" is gone (${entry.trash}); cannot revert`)
      }
      await rename(trash, target)
      description = `restored the deleted bundle "${directoryName}"`
      break
    }
    case 'bundle-create': {
      const target = join(root, entry.skill)
      const keep = join(root, TRASH_DIR, `${entry.id}-revert`)
      await mkdir(keep, { recursive: true })
      await rename(target, join(keep, entry.skill))
      description = `undid the creation of "${entry.skill}" (kept under ${TRASH_DIR})`
      break
    }
    case 'bundle-move': {
      const from = absolutePath(root, entry.from)
      const to = absolutePath(root, entry.to)
      try {
        await stat(from)
        throw new Error(`cannot move "${entry.skill}" back: ${entry.from} already exists`)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      await rename(to, from)
      // An archive/restore move also changed `archived_at` in the usage file.
      // Reversing the directory move without reversing that flag leaves the
      // bundle physically live but logically archived.
      if (entry.stateBefore !== undefined) {
        await mutateUsageFile(root, (usage) => {
          const record = usage[entry.skill] ?? {}
          for (const [key, value] of Object.entries(entry.stateBefore ?? {})) {
            if (value === undefined || value === null) delete record[key]
            else record[key] = value
          }
          usage[entry.skill] = record
        })
      }
      description = `moved "${entry.skill}" back from ${entry.to}`
      break
    }
    case 'state': {
      await mutateUsageFile(root, (usage) => {
        const record = usage[entry.skill] ?? {}
        for (const [key, value] of Object.entries(entry.before ?? {})) {
          if (value === undefined || value === null) delete record[key]
          else record[key] = value
        }
        usage[entry.skill] = record
      })
      description = `restored ${entry.skill}'s recorded state`
      break
    }
    default:
      throw new Error(`ledger entry ${entry.id} has unknown kind ${JSON.stringify(entry.kind)}`)
  }

  await appendLedgerEntry(root, {
    actor: 'rollback',
    action: 'rollback',
    skill: entry.skill,
    kind: 'rollback',
    revertOf: entry.id,
    summary: description,
  })
  return { entry, description }
}
