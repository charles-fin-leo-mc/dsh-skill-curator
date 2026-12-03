/**
 * Pure helpers for the skill self-management plugin.
 *
 * No Cordis and no host service is touched here, so every rule below can be
 * exercised without a composed harness. The rules that matter are the ones
 * `@deepseek-ai/dsh-skill-filesystem` enforces when it discovers a root:
 *
 *   - a skill directory bundle is `<root>/<name>/SKILL.md`, exactly one level
 *     deep (the watcher and discovery both use depth 1, so a `category/name`
 *     layout would be invisible);
 *   - the frontmatter must carry `name` and `description`;
 *   - `name` must be kebab-case, because `isSkillName` rejects everything else
 *     and the skill tool's `/name` gesture only recognizes that shape.
 */

import { join, resolve, sep } from 'node:path'

/** The exact shape `isSkillName` accepts in the installed harness. */
const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** Description length the catalog renders in full; longer text is truncated. */
export const CATALOG_DESCRIPTION_MAX = 500

/** Hermes' house standard: a description that fits one line of a model prompt. */
export const RECOMMENDED_DESCRIPTION_MAX = 60

/** A body past this size costs every later step of the session that loads it. */
export const OVERSIZED_BODY = 24_000

/** More supporting files than this stops being a curated set. */
export const REFERENCES_SPRAWL = 60

/**
 * Check a skill name against the harness grammar.
 * @param value - candidate name.
 * @returns whether the harness would accept it.
 */
export function isSkillName(value) {
  return typeof value === 'string' && value.length <= 64 && NAME_PATTERN.test(value)
}

/**
 * Directory of one skill bundle under a root.
 * @param root - absolute skills root.
 * @param name - validated skill name.
 * @returns absolute directory path.
 */
export function skillDirectory(root, name) {
  return join(root, name)
}

/**
 * Resolve a skill-relative supporting-file path without leaving the bundle.
 * @param directory - absolute skill directory.
 * @param relative - caller-supplied relative path.
 * @returns the absolute path, or undefined when it escapes the bundle.
 */
export function supportingFile(directory, relative) {
  if (typeof relative !== 'string' || relative.length === 0) return undefined
  if (relative.includes('\0')) return undefined
  const base = resolve(directory)
  const target = resolve(base, relative)
  if (target !== base && !target.startsWith(base + sep)) return undefined
  const trimmed = target.slice(base.length + 1).split(sep).join('/')
  if (trimmed.length === 0) return undefined
  // Reserved: SKILL.md is the skill itself, not a supporting file.
  if (trimmed.toUpperCase() === 'SKILL.MD') return undefined
  return { path: target, relative: trimmed }
}

/**
 * Split YAML frontmatter from a Markdown document.
 *
 * This reads the header as the small YAML subset a skill header actually uses:
 * plain scalars, single- and double-quoted scalars (including a quoted string
 * that wraps onto the next line), and block scalars (`|` / `>`, with chomping
 * and indentation indicators). A real YAML document can do far more, but a
 * field this reader cannot represent must stay `undefined` — every caller
 * treats that as "not ours", which is what makes a broken bundle visible as
 * `NOT LOADED` instead of silently missing.
 * @param text - raw file contents.
 * @returns frontmatter fields and body, or undefined without frontmatter.
 */
export function parseFrontmatter(text) {
  if (typeof text !== 'string') return undefined
  const normalized = text.replaceAll('\r\n', '\n')
  if (!normalized.startsWith('---\n')) return undefined
  const end = normalized.indexOf('\n---', 3)
  if (end < 0) return undefined
  const header = normalized.slice(4, end)
  const bodyStart = normalized.indexOf('\n', end + 4)
  const body = bodyStart < 0 ? '' : normalized.slice(bodyStart + 1)
  return {
    name: scalarField(header, 'name'),
    description: scalarField(header, 'description'),
    whenToUse: scalarField(header, 'whenToUse'),
    header,
    body: body.replace(/^\n+/, '').replace(/\s+$/, ''),
  }
}

/**
 * Read one scalar out of a frontmatter header.
 *
 * The header is split into top-level entries first, so a value that continues
 * on indented lines stays with its key. `description: >-` followed by text is
 * a legal, common form — the old single-line regex reported it as unreadable
 * and the harness then showed the skill as `NOT LOADED`, which is exactly the
 * failure this function exists to prevent.
 *
 * @param header - frontmatter text.
 * @param key - field name.
 * @returns the unquoted value, or undefined when the field is not a scalar this
 * reader can represent.
 */
export function scalarField(header, key) {
  const entry = splitHeaderEntries(header).find((item) => item.key === key)
  if (entry === undefined) return undefined
  return readYamlScalar(entry.lines)
}

/**
 * Strip the indentation a block scalar's content shares.
 * @param lines - content lines, already past the indicator.
 * @returns the common indent (0 when every line is blank).
 */
function blockIndent(lines) {
  let indent = Number.POSITIVE_INFINITY
  for (const line of lines) {
    if (line.trim() === '') continue
    const match = /^ */u.exec(line)
    indent = Math.min(indent, match?.[0].length ?? 0)
  }
  return Number.isFinite(indent) ? indent : 0
}

/** Decode the escapes a double-quoted YAML scalar may carry. */
function decodeDoubleQuoted(value) {
  let out = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char !== '\\') {
      out += char
      continue
    }
    const next = value[index + 1]
    index += 1
    if (next === 'n') out += '\n'
    else if (next === 't') out += '\t'
    else if (next === 'r') out += '\r'
    else if (next === '"') out += '"'
    else if (next === '\\') out += '\\'
    else if (next === '/') out += '/'
    else if (next === 'u' && /^[0-9a-fA-F]{4}$/u.test(value.slice(index + 1, index + 5))) {
      out += String.fromCharCode(Number.parseInt(value.slice(index + 1, index + 5), 16))
      index += 4
    } else return undefined
  }
  return out
}

/**
 * Fold the physical lines of a scalar into the single logical value YAML gives.
 *
 * Line breaks inside a quoted scalar and between plain-scalar lines fold to one
 * space; a blank line is a paragraph break and stays a newline. That is the
 * rule that makes `description: >-` read as one sentence instead of a file
 * full of indentation.
 *
 * @param lines - continuation lines, before indentation is stripped.
 * @returns the folded text.
 */
function foldLines(lines) {
  const content = []
  for (const line of lines) {
    if (line.trim() === '') {
      content.push('')
      continue
    }
    content.push(line.replace(/^ +/u, ''))
  }
  let out = ''
  let pendingBreak = false
  let started = false
  for (const line of content) {
    if (line === '') {
      pendingBreak = true
      continue
    }
    if (!started) {
      out = line
      started = true
    } else if (pendingBreak) {
      out += `\n${line}`
    } else {
      out += ` ${line}`
    }
    pendingBreak = false
  }
  return out
}

/**
 * Read the value lines of one header entry.
 * @param lines - the entry's lines, the first being `key: …`.
 * @returns the decoded string, or undefined for a shape it cannot represent.
 */
function readYamlScalar(lines) {
  const first = /^[A-Za-z0-9_-]+:[ \t]*(.*)$/u.exec(lines[0] ?? '')
  if (first === null) return undefined
  const head = first[1].trim()
  const rest = lines.slice(1)
  const hasContent = rest.some((line) => line.trim() !== '')

  // Block scalar: `|` keeps every line break, `>` folds them. The chomping
  // indicator (`-` strip, `+` keep) and an explicit indent digit may follow,
  // but a catalog description is a single line either way, so trailing line
  // breaks are dropped instead of leaking a newline into every summary.
  const block = /^([|>])([+-]?)([1-9]?)$/u.exec(head)
  if (block !== null) {
    if (!hasContent) return ''
    const indent = block[3] === '' ? blockIndent(rest) : Number(block[3])
    const rows = rest.map((line) => (line.trim() === '' ? '' : line.length >= indent ? line.slice(indent) : ''))
    while (rows.length > 0 && rows.at(-1) === '') rows.pop()
    return block[1] === '|' ? rows.join('\n') : foldLines(rows)
  }

  if (head === '') {
    // A plain scalar continued on the following lines: `description:` then
    // indented text. A nested mapping or list is not a scalar at all.
    if (!hasContent) return undefined
    for (const line of rest) {
      if (line.trim() === '') continue
      if (/^\s*(?:- |[A-Za-z0-9_-]+:)/u.test(line)) return undefined
    }
    const folded = foldLines(rest)
    return folded === '' ? undefined : folded
  }

  // A quoted scalar or a plain scalar may wrap onto indented lines. YAML folds
  // those breaks into one space (an empty line stays a paragraph break, which
  // `foldLines` preserves). Indentation is per-physical-line noise, not text.
  const continuation = rest.map((line) => line.replace(/^[ \t]+/u, ''))

  if (head.startsWith('"')) {
    const joined = [head, ...continuation].join(' ')
    // A quoted scalar may wrap; the value ends at the first unescaped quote.
    for (let index = 1; index < joined.length; index += 1) {
      if (joined[index] === '\\') {
        index += 1
        continue
      }
      if (joined[index] !== '"') continue
      const tail = joined.slice(index + 1).trim()
      if (tail !== '') return undefined
      return decodeDoubleQuoted(joined.slice(1, index))
    }
    return undefined
  }

  if (head.startsWith("'")) {
    const joined = [head, ...continuation].join(' ')
    for (let index = 1; index < joined.length; index += 1) {
      if (joined[index] !== "'") continue
      const tail = joined.slice(index + 1).trim()
      if (tail !== '') return undefined
      // Inside single quotes the only escape is '' for one quote.
      return joined.slice(1, index).replaceAll("''", "'")
    }
    return undefined
  }

  // Flow collections, anchors, aliases, and tags are not scalars; a caller that
  // asks for `description` must not be handed `{...}` rendered as text.
  if (/^[[{&*!]/u.test(head)) return undefined
  if (hasContent) {
    // Continuation lines that open a mapping or a list are structure, not the
    // rest of this value; a header we cannot represent stays undefined.
    for (const line of continuation) {
      if (/^(?:- |[A-Za-z0-9_-]+:)/u.test(line)) return undefined
    }
    return foldLines([head, ...rest])
  }
  const value = head
  // A plain scalar cannot hold `: ` (the parser reads a nested mapping) or an
  // inline ` #` (the rest becomes a comment and silently disappears). Reporting
  // those as readable would hide exactly the failure this parser exists to
  // surface, so they stay undefined.
  if (value.includes(': ') || value.includes(' #') || value.endsWith(':')) return undefined
  return value
}

/**
 * Collapse a value to the single line a frontmatter scalar can hold.
 * @param value - caller-supplied text.
 * @returns one line without tabs, newlines, or surrounding space.
 */
export function normalizeScalar(value) {
  return String(value ?? '')
    .replaceAll('\r\n', ' ')
    .replaceAll(/[\r\n\t]/gu, ' ')
    .trim()
}

/**
 * Render a YAML double-quoted scalar.
 *
 * Always quoting, rather than only when the text looks dangerous, is the point:
 * `description: Use when: the user asks` is invalid YAML (the parser reads a
 * second mapping), `description: a # note` silently drops the tail, and a value
 * like `null` becomes null. Each of those makes the whole skill undiscoverable
 * while the write still looks successful, so the safe encoding is chosen without
 * inspecting the text.
 * @param value - caller-supplied text.
 * @returns the escaped, quoted scalar.
 */
export function yamlQuote(value) {
  const escaped = normalizeScalar(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')
  return `"${escaped}"`
}

/**
 * Render a complete skill document.
 * @param input - the fields to write.
 * @returns the Markdown file contents.
 */
export function renderSkill(input) {
  const lines = ['---', `name: ${input.name}`, `description: ${yamlQuote(input.description)}`]
  if (input.whenToUse !== undefined && input.whenToUse.length > 0) {
    lines.push(`whenToUse: ${yamlQuote(input.whenToUse)}`)
  }
  if (input.modelInvocable === false) lines.push('disable-model-invocation: true')
  lines.push('metadata:')
  lines.push(`  managed-by: skill-manage`)
  if (input.category !== undefined && input.category.length > 0) {
    lines.push(`  category: ${yamlQuote(input.category)}`)
  }
  if (input.origin !== undefined && input.origin.length > 0) {
    lines.push(`  origin: ${yamlQuote(input.origin)}`)
  }
  lines.push(`  updated: ${new Date().toISOString().slice(0, 10)}`)
  lines.push('---', '')
  lines.push(input.body.trim())
  lines.push('')
  return lines.join('\n')
}

/**
 * Split a frontmatter header into top-level entries, keeping every line verbatim.
 *
 * A line starting at column 0 with `key:` opens an entry; every following line
 * (indented scalars, block-scalar text, list items, blank lines) belongs to it
 * until the next such line. Preserving the raw lines is what makes a rewrite
 * lossless: fields this plugin does not understand survive untouched.
 * @param header - frontmatter text without the delimiters.
 * @returns entries in file order.
 */
export function splitHeaderEntries(header) {
  const entries = []
  for (const line of header.split('\n')) {
    const keyed = /^([A-Za-z0-9_-]+):(.*)$/u.exec(line)
    if (keyed !== null) entries.push({ key: keyed[1], lines: [line] })
    else if (entries.length > 0) entries[entries.length - 1].lines.push(line)
    else entries.push({ key: undefined, lines: [line] })
  }
  return entries
}

/** Replace one entry with a single-line scalar, or append it when absent. */
function setScalarEntry(entries, key, line) {
  const index = entries.findIndex((entry) => entry.key === key)
  if (index < 0) entries.push({ key, lines: [line] })
  else entries[index] = { key, lines: [line] }
}

/** Refresh `metadata.updated` when the skill already carries that block. */
function touchMetadataDate(entries, date) {
  if (date === undefined) return
  const metadata = entries.find((entry) => entry.key === 'metadata')
  if (metadata === undefined) return
  for (let index = 1; index < metadata.lines.length; index += 1) {
    const match = /^(\s+)updated:\s*/u.exec(metadata.lines[index])
    if (match === null) continue
    metadata.lines[index] = `${match[1]}updated: ${date}`
    return
  }
}

/**
 * Rewrite a skill document while keeping the frontmatter it already has.
 *
 * `renderSkill` is for documents this plugin creates; it cannot be used to
 * replace an existing one, because a skill authored elsewhere carries fields
 * this plugin does not model — `user-invocable`, `disable-model-invocation`,
 * `version`, `tags`, `allowed-tools`. Re-rendering from a fixed field list
 * silently deletes them, and dropping an invocation switch changes who may load
 * the skill. So the header is edited in place: the three fields this tool owns
 * are replaced, everything else is copied through line for line.
 *
 * A `description: >-` folded scalar becomes the quoted one-line form, which is
 * an improvement (the header parser here cannot read a folded scalar at all).
 *
 * @param raw - the existing file contents.
 * @param fields - the fields to replace; `body` replaces the Markdown body.
 * @returns the new file contents.
 */
export function rewriteDocument(raw, fields) {
  const normalized = typeof raw === 'string' ? raw.replaceAll('\r\n', '\n') : ''
  if (!normalized.startsWith('---\n')) {
    throw new Error('this skill has no frontmatter block, so a rewrite would have to invent one; use patch instead')
  }
  const end = normalized.indexOf('\n---', 3)
  if (end < 0) throw new Error('this skill has no closing frontmatter delimiter; nothing was written')
  const header = normalized.slice(4, end)
  const entries = splitHeaderEntries(header)

  if (fields.name !== undefined) setScalarEntry(entries, 'name', `name: ${fields.name}`)
  if (fields.description !== undefined) {
    setScalarEntry(entries, 'description', `description: ${yamlQuote(fields.description)}`)
  }
  if (fields.whenToUse !== undefined) {
    if (fields.whenToUse.length > 0) setScalarEntry(entries, 'whenToUse', `whenToUse: ${yamlQuote(fields.whenToUse)}`)
    else {
      const index = entries.findIndex((entry) => entry.key === 'whenToUse')
      if (index >= 0) entries.splice(index, 1)
    }
  }
  touchMetadataDate(entries, fields.updated)

  const body = String(fields.body ?? '').replace(/^\n+/u, '').trimEnd()
  return ['---', ...entries.flatMap((entry) => entry.lines), '---', '', body, ''].join('\n')
}

/** Shape patterns that mark a body as incident narration instead of a rule. */
const INCIDENT_SHAPES = [
  /\b(?:PR|issue|ticket)\s*#?\d+/giu,
  /\b[0-9a-f]{7,40}\b/gu,
  /session-[0-9a-f-]{8,}/gu,
  /\b20\d{2}-\d{2}-\d{2}\b/gu,
]

/** Absolute host paths that only make sense on the machine that wrote them. */
const HOST_PATH_SHAPES = [
  /\b[A-Za-z]:\\Users\\[^\\\s]+/gu,
  /\/(?:home|Users)\/[A-Za-z0-9._-]+\//gu,
]

/**
 * Shapes of a global communication preference rather than a task procedure.
 *
 * "Be concise", "always answer in Chinese", "use this tone" are cross-task
 * habits. Written into one skill they only apply when that skill is loaded, and
 * a reviewer that treats them as skill signals duplicates them across several
 * skills. The check is deliberately conservative: a writing-style skill may
 * legitimately talk about tone, so it only fires when the body is dominated by
 * preference language and carries no procedure.
 */
const PREFERENCE_SHAPES = [
  /\b(?:always|never|be concise|be brief|be verbose|reply|respond|tone|verbosity|formatting|use (?:english|chinese))\b/giu,
  /(?:始终|永远|不要|请用中文|用英文|简洁|冗长|语气|口吻|格式|回复风格|说话方式)/gu,
]

/** Procedure shapes that mark a body as an actual how-to, not a preference note. */
const PROCEDURE_SHAPES = [
  /^#{1,3}\s+\S+/gmu,
  /(?:^|\n)\s*(?:\d+[.)]|[-*])\s+\S+/gu,
  /```/gu,
  /\b(?:run|execute|command|step|install|config|patch|call)\b/giu,
  /(?:执行|运行|命令|步骤|安装|配置|调用|参数)/gu,
]

function countMatches(text, shapes) {
  let total = 0
  for (const shape of shapes) total += text.match(shape)?.length ?? 0
  return total
}

/**
 * Review a skill the way a reviewer would before it becomes permanent
 * instruction text for later sessions.
 *
 * Findings never block a write — the caller decides. Blocking here would make
 * the tool lie about what it wrote, and a warning the model can act on is worth
 * more than a refusal it has to work around.
 * @param input - the document being written.
 * @returns human-readable findings, most severe first.
 */
export function lintSkill(input) {
  const findings = []
  const description = input.description ?? ''
  const body = input.body ?? ''

  if (description.length > CATALOG_DESCRIPTION_MAX) {
    findings.push(
      `description is ${description.length} chars; the catalog truncates at ${CATALOG_DESCRIPTION_MAX} and a truncated description is what the model chooses from`,
    )
  } else if (description.length > RECOMMENDED_DESCRIPTION_MAX) {
    findings.push(`description is ${description.length} chars; ${RECOMMENDED_DESCRIPTION_MAX} is the one-line target`)
  }
  if (body.length > OVERSIZED_BODY) {
    findings.push(`body is ${body.length} chars; past ${OVERSIZED_BODY} it stays in context for the rest of every session that loads it`)
  }
  if (body.trim().length === 0) {
    findings.push('body is empty: a skill with no procedure still costs a catalog line and teaches nothing')
  }

  const incident = INCIDENT_SHAPES.reduce((sum, shape) => sum + (body.match(shape)?.length ?? 0), 0)
  if (incident >= 3) {
    findings.push(
      `${incident} incident-shaped tokens (PR/issue numbers, commit hashes, dates, session ids): capture the rule, not the story — the next session cannot resolve them`,
    )
  }

  const hostPaths = HOST_PATH_SHAPES.reduce((sum, shape) => sum + (body.match(shape)?.length ?? 0), 0)
  if (hostPaths > 0) {
    findings.push(`${hostPaths} absolute user path(s): they are true on this machine only`)
  }

  // A preference note is not a skill. This is the boundary the reviewer prompt
  // states: a cross-task habit belongs in the persona/global rules, because a
  // skill only applies when the model happens to load it.
  const preference = countMatches(body, PREFERENCE_SHAPES)
  const procedure = countMatches(body, PROCEDURE_SHAPES)
  if (preference >= 4 && procedure === 0) {
    findings.push(
      `${preference} preference-shaped phrase(s) and no procedure: if this is a global tone/language/format habit, it belongs in the persona or global rules, not in one skill`,
    )
  }

  if (typeof input.references === 'number' && input.references > REFERENCES_SPRAWL) {
    findings.push(`${input.references} supporting files; past ${REFERENCES_SPRAWL} the set stops being curated`)
  }
  return findings
}

/**
 * Choose where a skill of a given reach belongs.
 *
 * A project-only procedure written into the user root leaks into every other
 * repository the harness opens; the project root is the cheaper mistake to
 * make because it is visible in that repository's own tree.
 * @param options - both candidate roots and the requested scope.
 * @returns the root, the source label, and a warning when the split is a guess.
 */
export function chooseRoot(options) {
  const requested = options.scope ?? 'user'
  if (requested === 'project' && options.projectRoot !== undefined) {
    return { root: options.projectRoot, source: 'project-dsh' }
  }
  if (requested === 'project') {
    return {
      root: options.userRoot,
      source: 'user-dsh',
      warning: 'no project root was resolved, so the skill was written to the user root and is visible in every workspace',
    }
  }
  return { root: options.userRoot, source: 'user-dsh' }
}

/**
 * Count skill bundles in a directory listing.
 * @param entries - directory entry names with their kind.
 * @returns names that look like bundles.
 */
export function bundleNames(entries) {
  return entries.filter((entry) => entry.kind === 'directory').map((entry) => entry.name)
}

/** Name similarity at or above this is a duplicate, not a variant. */
export const DUPLICATE_NAME = 0.6

/** Text similarity at or above this blocks one create so the caller can look. */
export const DUPLICATE_TEXT = 0.62

/** Text similarity worth reporting in a review pass; below the block threshold on purpose. */
export const CLUSTER_TEXT = 0.5

/** Past this many bundles the catalog competes with the work itself. */
export const CATALOG_BUDGET = 40

/**
 * Fold a name or description into comparable tokens.
 *
 * CJK has no spaces to split on, so the description comparison works on
 * character bigrams instead — enough to catch "两个都在讲同一个流程" without
 * pulling in a tokenizer.
 * @param text - raw text.
 * @returns lowercase tokens or a cleaned string.
 */
function comparable(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, ' ')
    .trim()
}

function nameTokens(name) {
  return comparable(name).split(' ').filter((token) => token.length > 0)
}

function bigrams(text) {
  const clean = comparable(text).replace(/ /gu, '')
  const set = new Set()
  for (let index = 0; index + 1 < clean.length; index += 1) set.add(clean.slice(index, index + 2))
  if (set.size === 0 && clean.length === 1) set.add(clean)
  return set
}

function intersection(left, right) {
  let shared = 0
  for (const item of left) if (right.has(item)) shared += 1
  return shared
}

/**
 * Compare a candidate skill against what is already installed.
 *
 * Two signals, because they fail differently: names catch "same thing, another
 * word" and text catches "different name, same procedure".
 *
 * The text signal is Jaccard over character bigrams, not containment. Measured
 * on a real 17-skill catalog, unrelated pairs already reach 0.74 containment —
 * shared English boilerplate ("use when the user", "not for") dominates the
 * short side — while Jaccard tops out near 0.43. Containment cannot separate
 * "reworded copy" from "both are written in English"; Jaccard can.
 *
 * @param input - candidate name and description.
 * @param existing - installed summaries ({ name, description }).
 * @returns the closest few, worst offenders first; empty when nothing is close.
 */
export function similarSkills(input, existing) {
  const tokens = nameTokens(input.name)
  const text = bigrams(`${input.name} ${input.description ?? ''}`)
  const scored = []

  for (const skill of existing) {
    if (typeof skill?.name !== 'string' || skill.name === input.name) continue
    const otherTokens = nameTokens(skill.name)
    const left = new Set(tokens)
    const right = new Set(otherTokens)
    const union = new Set([...left, ...right])
    let nameScore = union.size === 0 ? 0 : intersection(left, right) / union.size

    // One name being the other plus a suffix ("panel" / "panel-plugin") scores
    // low under Jaccard but is the duplicate shape people actually write.
    const [shorter, longer] = tokens.length <= otherTokens.length ? [tokens, otherTokens] : [otherTokens, tokens]
    if (shorter.length > 0 && shorter.length < longer.length && shorter.every((token, index) => token === longer[index])) {
      nameScore = Math.max(nameScore, shorter.length / longer.length + 0.15)
    }

    const otherText = bigrams(`${skill.name} ${skill.description ?? ''}`)
    const unionText = [...new Set([...text, ...otherText])].length
    const textScore = unionText === 0 ? 0 : intersection(text, otherText) / unionText

    if (nameScore < 0.45 && textScore < 0.45) continue
    scored.push({
      name: skill.name,
      nameScore,
      textScore,
      peak: Math.max(nameScore, textScore),
    })
  }

  return scored.sort((left, right) => right.peak - left.peak).slice(0, 3)
}

/**
 * Review the whole catalog for the two ways it decays: copies and bloat.
 *
 * This is the deterministic half of a maintenance pass. It finds likely copies
 * and oversized bodies and states the action; deciding which member of a pair
 * survives is judgment, and that stays with the caller.
 *
 * Copies are reported as pairs, never as clusters: a transitive grouping turns
 * two coincidental matches into one bogus "merge all eight" instruction, which
 * is worse than no report at all.
 *
 * @param summaries - installed summaries ({ name, description, bytes, problem }).
 * @returns human-readable findings, emptiest last; empty when the catalog is clean.
 */
export function reviewCatalog(summaries) {
  const loadable = summaries.filter((summary) => summary?.problem === undefined)
  const findings = []

  const pairs = []
  for (let index = 0; index < loadable.length; index += 1) {
    for (let other = index + 1; other < loadable.length; other += 1) {
      const left = loadable[index]
      const right = loadable[other]
      const [score] = similarSkills({ name: left.name, description: left.description }, [right])
      if (score === undefined) continue
      if (score.nameScore < DUPLICATE_NAME && score.textScore < CLUSTER_TEXT) continue
      pairs.push({ left: left.name, right: right.name, nameScore: score.nameScore, textScore: score.textScore, peak: score.peak })
    }
  }

  pairs.sort((left, right) => right.peak - left.peak)
  for (const pair of pairs.slice(0, 8)) {
    const name = Math.round(pair.nameScore * 100)
    const text = Math.round(pair.textScore * 100)
    findings.push(
      `${pair.left} ≈ ${pair.right} (names ${name}% alike, text ${text}%) — if one procedure, fold the weaker into the stronger and delete it`,
    )
  }
  if (pairs.length > 8) {
    findings.push(`...and ${pairs.length - 8} more pair(s) at the same level; start with the closest`)
  }

  const heavy = loadable
    .filter((summary) => (summary.bytes ?? 0) > OVERSIZED_BODY)
    .sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0))
  for (const summary of heavy) {
    findings.push(`${summary.name} — ${Math.round((summary.bytes ?? 0) / 1024)} KB body: loaded wholesale every session, so move the reference detail into a supporting file`)
  }

  const broken = summaries.filter((summary) => summary?.problem !== undefined)
  for (const summary of broken) {
    findings.push(`${summary.name} — NOT LOADED (${summary.problem}): the catalog line is dead weight until the frontmatter is fixed`)
  }

  const longDescriptions = loadable.filter((summary) => (summary.description ?? '').length > CATALOG_DESCRIPTION_MAX)
  if (longDescriptions.length > 0) {
    findings.push(
      `${longDescriptions.map((summary) => summary.name).join(', ')} — description past ${CATALOG_DESCRIPTION_MAX} chars is truncated in the catalog, so the tail is buying nothing`,
    )
  }

  const sprawl = loadable.filter((summary) => (summary.references ?? 0) > REFERENCES_SPRAWL)
  if (sprawl.length > 0) {
    findings.push(
      `${sprawl.map((summary) => `${summary.name} (${summary.references} files)`).join(', ')} — past ${REFERENCES_SPRAWL} supporting files this stops being a curated package; prune it or split the topic into its own skill`,
    )
  }

  return findings
}
