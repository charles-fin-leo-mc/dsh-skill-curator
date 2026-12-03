/**
 * The `.usage.json` document, and the one lane that writers queue on.
 *
 * Telemetry has to be durable before a caller reads it back: the tool reports a
 * write only after the count is on disk, and the lifecycle pass archives from
 * the same numbers. Keeping the read/write pair here means the index half and
 * the lifecycle half cannot create two independent writers for one file.
 */

import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { replaceFile } from './fsatomic.js'

/** Relative to the skills root, like hermes' own `.usage.json`. */
export const USAGE_FILE = '.usage.json'

/**
 * Every mutation is applied to one JSON document, so they must not interleave:
 * a load observed through `tools/result` can land while a write is in flight.
 */
let lane = Promise.resolve()

/**
 * Read the usage map; a corrupt file is treated as empty rather than fatal.
 * @param root - the skills root that owns the file.
 * @returns the parsed map.
 */
export async function readUsageFile(root) {
  try {
    const text = await readFile(join(root, USAGE_FILE), 'utf8')
    const data = JSON.parse(text)
    return data !== null && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

/**
 * Apply one mutation to the usage map and persist it atomically.
 *
 * Awaited by callers that read the file immediately afterwards. Failures are
 * swallowed: telemetry must never turn a successful skill write into a failed
 * one.
 *
 * @param root - the skills root that owns the file.
 * @param mutate - receives the map and the current time.
 * @returns the settled chain.
 */
export function mutateUsageFile(root, mutate) {
  lane = lane
    .then(async () => {
      const usage = await readUsageFile(root)
      const before = JSON.stringify(usage)
      mutate(usage, Date.now())
      // A read-only reconcile on a root that carries nothing must not create the
      // directory or an empty `.usage.json`: merely opening the panel in a repo
      // should not leave a `.dsh/skills/` behind.
      if (JSON.stringify(usage) === before) return
      await mkdir(root, { recursive: true })
      await replaceFile(join(root, USAGE_FILE), `${JSON.stringify(usage, null, 2)}\n`)
    })
    .catch(() => {
      // see above: telemetry is a side channel, never a gate
    })
  return lane
}
