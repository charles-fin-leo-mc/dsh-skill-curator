/**
 * Atomic writes and the single writer lane.
 *
 * Two failures motivated this file, and they need different cures:
 *
 *   - A half-written skill document. Discovery reads SKILL.md at every step
 *     boundary, so a truncated frontmatter makes the skill vanish until someone
 *     notices. Writing beside the target and renaming leaves the observed file
 *     either old or new, never partial.
 *   - Two writers. `patch` is a read-modify-write of the whole file, and three
 *     things can author one at the same time: the parent agent, a subagent, and
 *     the background curator. Without a lane the later write silently wins and
 *     both callers are told they succeeded. The lane serializes every mutation
 *     this plugin performs; `expected` additionally refuses a write that was
 *     based on text which has since changed on disk (an external editor, the
 *     `write` tool, a hand-edit).
 *
 * The lane is per process, which is the scope that matters: one plugin instance
 * owns every tool call in the profile, subagents included. It is deliberately
 * *not* held across a fork-and-wait (the curator pass), because the forked agent
 * calls this same tool — a lock held there would deadlock on itself.
 */

import { link, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

/** Tail of the writer lane; every mutation appends itself here. */
let lane = Promise.resolve()

/**
 * Run `task` with exclusive access to the plugin's file mutations.
 *
 * Failures propagate to the caller but never poison the lane: the next task
 * runs whether the previous one resolved or rejected.
 * @param task - the mutation to run.
 * @returns whatever the task returns.
 */
export function withWriteLock(task) {
  const run = lane.then(
    () => task(),
    () => task(),
  )
  lane = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/** A temporary sibling that no discovery layer will mistake for a skill file. */
function temporaryFor(file) {
  return `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
}

/**
 * Replace a file's contents atomically.
 *
 * @param file - absolute target path.
 * @param text - contents to write.
 * @param options - `expected` refuses the write when the file no longer holds
 *   exactly that text, which is how a stale read-modify-write is caught.
 */
export async function replaceFile(file, text, options = {}) {
  if (options.expected !== undefined) {
    let current
    try {
      current = await readFile(file, 'utf8')
    } catch {
      throw new Error(`refusing to write ${file}: it disappeared after it was read (re-read it and retry)`)
    }
    if (current !== options.expected) {
      throw new Error(
        `refusing to write ${file}: it changed on disk after this call read it (another writer, or a hand edit). Re-read the skill and retry the change.`,
      )
    }
  }
  const temporary = temporaryFor(file)
  await writeFile(temporary, text, 'utf8')
  try {
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

/**
 * Create a file that must not already exist, without ever exposing a partial one.
 *
 * `rename` overwrites, so creation uses a hard link: it fails with `EEXIST`
 * when the target is there and publishes the finished file in one step
 * otherwise. A volume that cannot hard-link falls back to an exclusive create.
 *
 * @param file - absolute target path.
 * @param text - contents to write.
 */
export async function createFile(file, text) {
  const temporary = temporaryFor(file)
  await writeFile(temporary, text, 'utf8')
  try {
    await link(temporary, file)
    await rm(temporary, { force: true })
  } catch (error) {
    await rm(temporary, { force: true })
    if (error?.code === 'EEXIST') {
      const exists = new Error(`a skill named "${file}" already exists`)
      exists.code = 'EEXIST'
      throw exists
    }
    // Hard links are refused on some volumes; an exclusive create is the closest
    // guarantee available there, and it still refuses an existing target.
    await writeFile(file, text, { encoding: 'utf8', flag: 'wx' })
  }
}
