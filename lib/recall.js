/**
 * Recall diagnostics for skills that never got loaded.
 *
 * "Written but never loaded" has two very different causes: the skill really is
 * not needed, or its one-line trigger is written so the model never picks it.
 * The second is cheap to fix and invisible from counts, so this module checks
 * the three failure shapes that actually occur in a bilingual catalog:
 *
 *   - the description is in the wrong language for the body (a Chinese skill
 *     described in English, or the reverse);
 *   - the description names a topic but no trigger ("PDF tables" instead of
 *     "Use when extracting tables from a PDF");
 *   - the description overlaps a sibling closely enough that the boundary is
 *     unclear, so neither is chosen.
 *
 * Findings are advisory: the fix is to edit the description, not the body.
 */

import { CLUSTER_TEXT, similarSkills } from './skills.js'

function letters(text) {
  const value = String(text ?? '')
  const cjk = (value.match(/[\u4e00-\u9fff]/gu) ?? []).length
  const latin = (value.match(/[A-Za-z]/gu) ?? []).length
  return { cjk, latin }
}

/** Fraction of letters that are CJK; 0 when there are none. */
export function cjkRatio(text) {
  const { cjk, latin } = letters(text)
  const total = cjk + latin
  return total === 0 ? 0 : cjk / total
}

const TRIGGER_SHAPE =
  /(?:\buse\s+when\b|\buse\s+(?:it\s+)?for\b|\bwhen\s+(?:the\s+)?user\b|\bfor\s+(?:writing|reading|extracting|creating|editing|fixing|reviewing|building)\b|当|用于|适用|需要|如果要|凡是|遇到|写作|写作时)/iu

/**
 * Diagnose why a never-loaded skill may not be getting recalled.
 *
 * @param input - `{ name, description, whenToUse, body }`.
 * @param siblings - installed summaries `{ name, description }` (body-free).
 * @param options - `maxSiblings` (default 6).
 * @returns human-readable findings; empty when the trigger looks healthy.
 */
export function diagnoseRecall(input, siblings, options = {}) {
  const findings = []
  const description = String(input?.description ?? '')
  const whenToUse = typeof input?.whenToUse === 'string' ? input.whenToUse : ''
  const body = String(input?.body ?? '')
  const triggerText = `${description} ${whenToUse}`.trim()

  const descriptionCjk = cjkRatio(description)
  const bodyCjk = cjkRatio(body)
  if (description.length >= 12 && body.length >= 80) {
    if (descriptionCjk < 0.05 && bodyCjk > 0.2) {
      findings.push('description is English while the body is mostly Chinese — a Chinese-speaking session may never match this line')
    } else if (descriptionCjk > 0.8 && bodyCjk < 0.15) {
      findings.push('description is Chinese while the body is mostly English — an English session may never match this line')
    }
  }

  if (triggerText.length > 0 && !TRIGGER_SHAPE.test(triggerText)) {
    findings.push(
      'description names a topic but no trigger — start it with "Use when/for…" (or 用于/当…) so the model can tell when to load it',
    )
  }
  if (triggerText.length > 0 && triggerText.length < 18) {
    findings.push('description is very short for a catalog line; name the task and the moment in one sentence')
  }

  const maxSiblings = Number.isFinite(options.maxSiblings) && options.maxSiblings > 0 ? Math.floor(options.maxSiblings) : 6
  // Score every sibling, then keep the strongest few. Slicing the input first
  // meant a catalog past six skills only ever compared against the six
  // alphabetically-first names, which is exactly the set least likely to collide.
  const close = similarSkills(
    { name: input?.name ?? '', description },
    (siblings ?? []).filter((sibling) => sibling?.name !== input?.name),
  )
    .filter((row) => row.textScore >= CLUSTER_TEXT)
    .slice(0, maxSiblings)
  if (close.length > 0) {
    findings.push(
      `description overlaps ${close.map((row) => row.name).join(', ')} — if the two procedures differ, say how in one clause; otherwise one owns the trigger`,
    )
  }

  return findings
}

/**
 * Estimate what the catalog costs on every request.
 *
 * Both halves ride in the prompt for every step, so the number that matters is
 * the sum over all skills, not any single description.
 *
 * @param summaries - installed summaries `{ name, description, whenToUse }`.
 * @returns `{ tokens, chars, skills }`.
 */
export function catalogCost(summaries) {
  let chars = 0
  for (const summary of summaries ?? []) {
    chars += String(summary?.name ?? '').length + String(summary?.description ?? '').length + 2
    if (typeof summary?.whenToUse === 'string') chars += summary.whenToUse.length
  }
  return { chars, tokens: Math.ceil(chars / 4), skills: (summaries ?? []).length }
}
