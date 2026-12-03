/**
 * Reading installed skill bundles off disk.
 *
 * Pure filesystem helpers: no plugin context, no telemetry, no policy. The tool,
 * the catalog payload, and the usage reconcile all read bundles the same way, so
 * the reader lives here instead of inside the tool closure.
 */

import { access, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isSkillName, parseFrontmatter } from './skills.js'
/**
 * List skill bundle names directly under a root.
 * @param root - absolute skills root.
 * @returns bundle names, sorted.
 */
export async function listBundles(root) {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const names = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.')) continue
    try {
      await access(join(root, entry.name, 'SKILL.md'))
      names.push(entry.name)
    } catch {
      // a directory without SKILL.md is not a skill bundle
    }
  }
  return names.sort()
}

/**
 * Count the files in a bundle other than SKILL.md.
 *
 * The count is what turns "this is a skill" into "this is a package": a merge
 * that only rewrites SKILL.md and deletes the directory silently loses
 * references/, scripts/, and templates/. Capped and depth-limited, because the
 * number only has to cross a sprawl threshold to be useful.
 *
 * @param directory - absolute bundle directory.
 * @returns the file count, capped at 200.
 */
export async function countFilesBelow(directory) {
  let total = 0
  const walk = async (current, depth) => {
    if (depth > 4 || total >= 200) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (total >= 200) return
      if (entry.isDirectory()) {
        await walk(join(current, entry.name), depth + 1)
      } else if (entry.isFile() && entry.name !== 'SKILL.md') {
        total += 1
      }
    }
  }
  await walk(directory, 0)
  return total
}

/**
 * List the supporting files of one bundle, relative and sorted.
 *
 * A count alone cannot answer "is there already a references/api.md I should
 * extend?". The reviewer is restricted to `skill_manage`, with no glob or read,
 * so without this it has to guess a filename before it can inspect anything.
 *
 * @param directory - absolute bundle directory.
 * @param limit - cap on returned names (the count stays honest separately).
 * @returns `{ files, truncated }` with POSIX-style relative paths.
 */
export async function listFilesBelow(directory, limit = 80) {
  const files = []
  let truncated = false
  const walk = async (current, prefix, depth) => {
    if (depth > 4) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (files.length >= limit) {
        truncated = true
        return
      }
      if (entry.isDirectory()) {
        await walk(join(current, entry.name), `${prefix}${entry.name}/`, depth + 1)
      } else if (entry.isFile() && !(prefix === '' && entry.name === 'SKILL.md')) {
        files.push(`${prefix}${entry.name}`)
      }
    }
  }
  await walk(directory, '', 0)
  return { files, truncated }
}

/**
 * Read the summary fields of one installed skill.
 *
 * `problem` is set when the harness would skip this bundle. Listing it as
 * healthy would be worse than listing nothing: the caller is asking "what can
 * this session load", and a bundle the discovery layer rejects is not part of
 * that answer.
 * @param root - absolute skills root.
 * @param bundle - directory name.
 * @param options - `references: true` counts supporting files (an extra walk).
 * @returns name, description, optional supporting-file count, and a problem when it is not loadable.
 */
export async function readSummary(root, bundle, options = {}) {
  const references = options.references === true ? await countFilesBelow(join(root, bundle)) : undefined
  try {
    const text = await readFile(join(root, bundle, 'SKILL.md'), 'utf8')
    const parsed = parseFrontmatter(text)
    if (parsed === undefined) {
      return { name: bundle, description: '', bytes: text.length, references, problem: 'unreadable frontmatter' }
    }
    if (parsed.name === undefined || !isSkillName(parsed.name)) {
      return { name: bundle, description: parsed.description ?? '', bytes: text.length, references, problem: 'missing or invalid `name`' }
    }
    if (parsed.description === undefined) {
      return { name: parsed.name, description: '', bytes: text.length, references, problem: 'missing `description`' }
    }
    return { name: parsed.name, description: parsed.description, bytes: text.length, references }
  } catch {
    return { name: bundle, description: '', references, problem: 'SKILL.md could not be read' }
  }
}

/**
 * One catalog-style line for a bundle, flagging what discovery would reject.
 * @param summary - the read summary.
 * @returns the line.
 */
export function summaryLine(summary) {
  const head = `- ${summary.name}: ${summary.description}`
  const files = (summary.references ?? 0) > 10 ? ` [${summary.references} supporting files]` : ''
  return summary.problem === undefined ? `${head}${files}` : `${head}${files}  ← NOT LOADED: ${summary.problem}`
}

