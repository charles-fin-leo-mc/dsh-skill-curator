/**
 * Filesystem locations shared by the tool and the panel half.
 *
 * Kept apart from the tool body because both modules need the same answer:
 * duplicating the "nearest .git ancestor" walk is how a project skill ends up
 * maintained in one place and reported from another.
 */

import { access } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
/**
 * Resolve the project-local skills root for an agent.
 *
 * The harness scans `<project>/.dsh/skills` where `<project>` is the nearest
 * ancestor holding `.git`. Mirrored here rather than asked for, because
 * `workingDirectory` reports the cwd, not the project root.
 * @param cwd - the agent's working directory, when one is known.
 * @returns the project skills directory, or undefined outside a repository.
 */
export async function projectSkillsRoot(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  let current = resolve(cwd)
  for (;;) {
    try {
      await access(join(current, '.git'))
      return join(current, '.dsh', 'skills')
    } catch {
      const parent = dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }
}

