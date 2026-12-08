/**
 * dsh-skill-manage — Hermes-style agent-managed skills for the DeepSeek Harness.
 *
 * The harness already discovers, watches, and re-publishes skills: a file
 * written into a skills root is picked up by `@deepseek-ai/dsh-skill-filesystem`
 * and the next `agent/pre-step` republishes the catalog. What it does not have is
 * a way for the model to author one — there is `write`, but no shape for
 * frontmatter, no patch semantics, and no rule about what is worth saving.
 *
 * This plugin adds exactly that layer and nothing else:
 *
 *   1. `skill_manage` — create / patch / rewrite / delete / write_file /
 *      remove_file / list, mirroring the action set agents already expect;
 *   2. a short prompt context naming when a skill is worth writing, which is the
 *      part that makes the loop self-starting rather than merely possible.
 *
 * Durability is the file, not the plugin: nothing here registers runtime skills,
 * so a restart changes nothing and the harness' own discovery remains the single
 * source of truth.
 */

import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'

import z from '@deepseek-ai/schemastery'

import {
  CATALOG_BUDGET,
  DUPLICATE_NAME,
  DUPLICATE_TEXT,
  REFERENCES_SPRAWL,
  chooseRoot,
  isSkillName,
  lintSkill,
  normalizeScalar,
  parseFrontmatter,
  renderSkill,
  reviewCatalog,
  rewriteDocument,
  similarSkills,
  skillDirectory,
  supportingFile,
} from './lib/skills.js'
import {
  ORIGIN_ADOPTED,
  ORIGIN_AGENT_CHAT,
  ORIGIN_AGENT_MANAGED,
  ORIGIN_AGENT_REVIEW,
  ORIGIN_USER,
  bumpCleanUse,
  bumpFriction,
  bumpPatch,
  bumpUse,
  churnRows,
  isManagedOrigin,
  lifecycleState,
  pruneUsage,
  usageReport,
} from './lib/usage.js'
import { mutateUsageFile, readUsageFile } from './lib/usagefile.js'
import { runCurator, startCuratorSchedule } from './lib/curator.js'
import { isPluginSessionId, runSessionReview, shouldStartReview } from './lib/review.js'
import { budgetStatus } from './lib/budget.js'
import { applyPending, listPending, pendingHead, rejectPending, stageFileChange } from './lib/pending.js'
import { catalogCost, diagnoseRecall } from './lib/recall.js'
import { regressionRows } from './lib/regression.js'
import { runSeedSelfTest } from './lib/seed-probe.js'
import { listSnapshots, restoreSnapshot } from './lib/backup.js'
import { archiveSkill, findArchived, lifecyclePlan, listArchived, restoreArchivedSkill } from './lib/lifecycle.js'
import {
  configureLedger,
  findLedgerEntry,
  readLedger,
  recentLedger,
  recordBundleCreate,
  recordBundleMove,
  recordBundleRemoval,
  recordFileChange,
  recordStateChange,
  revertLedgerEntry,
} from './lib/ledger.js'
import { createFile, replaceFile, withWriteLock } from './lib/fsatomic.js'
import { listBundles, countFilesBelow, listFilesBelow, readSummary, summaryLine } from './lib/bundles.js'
import { projectSkillsRoot } from './lib/paths.js'
import {
  ACTION_PATH,
  CATALOG_PATH,
  disposeScopeHandles,
  readOnlySkills,
  reconcileUsage,
  serveCatalog,
} from './lib/catalog.js'

/** Panel settings route. The panel owns its form; DSH only auto-renders volatile rows. */
const CONFIG_PATH = '/skill-manage/config'

/** Telemetry lives beside the skills it describes, as hermes' `.usage.json` does. */
// Cordis plugin identity, kept equal to the patch row id for logs and
// diagnostics. The panel's config route keys off the row id, not this name.
export const name = 'dsh-skill-manage'

/** `tools` registers the action, `systemPrompt` carries the trigger guidance. */
export const inject = ['tools', 'systemPrompt']

/** Actions this tool accepts, in the order the description lists them. */
const ACTIONS = [
  'create',
  'patch',
  'rewrite',
  'delete',
  'write_file',
  'remove_file',
  'list',
  'show',
  'status',
  'curate',
  'maintain',
  'rollback',
  'pin',
  'unpin',
  'lock',
  'unlock',
  'archive',
  'restore',
  'adopt',
  'unadopt',
]

/** Actions that author a skill file, and therefore record a patch. */
const WRITE_ACTIONS = new Set(['create', 'patch', 'rewrite', 'write_file', 'remove_file'])

/**
 * Read a boolean argument.
 *
 * Tool arguments are JSON-typed, but a caller that spells the flag out as a
 * string still means it — treating `"true"` as absent silently skipped the
 * maintenance pass, which looks exactly like "nothing to report".
 * @param value - the argument as received.
 * @returns whether it means yes.
 */
function isTrue(value) {
  return value === true || value === 'true' || value === 1 || value === '1'
}

/** Read an optional non-empty string setting. */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Turn `provider` + `model` settings into the route `AgentOptions` expects.
 *
 * `reviewModel` may also be written as `provider/model` (the same shape the
 * model picker shows), so one setting is enough in the common case.
 * @param provider - the optional provider setting.
 * @param model - the optional model setting.
 * @returns `{ provider?, model }`, or undefined when unset.
 */
function modelRoute(provider, model) {
  const modelValue = nonEmpty(model)
  if (modelValue === undefined) return undefined
  const providerValue = nonEmpty(provider)
  if (providerValue !== undefined) return { provider: providerValue, model: modelValue }
  const slash = modelValue.indexOf('/')
  if (slash > 0 && slash < modelValue.length - 1) {
    return { provider: modelValue.slice(0, slash), model: modelValue.slice(slash + 1) }
  }
  return { model: modelValue }
}

/** Root the plugin writes to when no config overrides it. */
function defaultRoot(config) {
  if (typeof config?.skillsDir === 'string' && config.skillsDir.length > 0) {
    return resolve(config.skillsDir)
  }
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'skills')
}

/** Exact files read during the current autonomous review, keyed by child agent. */
const reviewReads = new Map()

/** Same idea for write counts, so one review pass cannot snowball a skill. */
const reviewWrites = new Map()

function markReviewRead(exec, path) {
  const id = exec?.agent?.id
  if (typeof id !== 'string' || !isPluginSessionId(id)) return
  const reads = reviewReads.get(id) ?? new Set()
  reads.add(resolve(path))
  reviewReads.set(id, reads)
}

function assertReviewRead(exec, path, label) {
  const id = exec?.agent?.id
  if (typeof id !== 'string' || !isPluginSessionId(id)) return
  const reads = reviewReads.get(id)
  if (reads === undefined || !reads.has(resolve(path))) {
    throw new Error(`read-before-write required: call skill_manage show for ${label} in this review before changing it`)
  }
}

/** Read the usage map; a corrupt file is treated as empty rather than fatal. */
const readUsage = readUsageFile

/**
 * Apply one mutation to the usage map and persist it atomically.
 * @param root - the skills root that owns the file.
 * @param mutate - receives the map and the current time.
 * @returns the settled chain.
 */
const mutateUsage = mutateUsageFile

/** Parse a JSON string argument, tolerating anything else. */
function asJson(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/**
 * One-line receipt for a written document, so the model can see what landed.
 * @param target - absolute path written.
 * @param input - what was written.
 * @param findings - lint output.
 * @returns the tool result text.
 */
function receipt(target, input, findings) {
  const lines = [
    `Wrote ${input.name} to ${target}`,
    `${input.body.trim().length} body chars, description ${input.description.length} chars.`,
  ]
  if (findings.length > 0) {
    lines.push('', 'Review before relying on it:')
    for (const finding of findings) lines.push(`- ${finding}`)
  }
  lines.push(
    '',
    'The catalog refreshes on the next step; other sessions see it on their next message.',
  )
  return lines.join('\n')
}

/**
 * Settings form. Only the fields a user actually turns are visible; the rest stay
 * in the schema (hidden) so an existing `cordis.patch.yml` keeps validating.
 *
 * Cost is stated where it is decided: the review fork spends the session model's
 * tokens unless `auxModel` names a cheaper route, and `dailyTokenBudget` is the
 * hard stop. Everything is on by default so the first run shows the full loop.
 */
export const Config = z.object({
  guidance: z
    .boolean()
    .default(true)
    .description('注入「什么时候该写技能」的引导上下文 / Prompt guidance for when a skill is worth writing.'),
  creationNudgeInterval: z
    .number()
    .default(15)
    .min(0)
    .step(1)
    .description(
      '每累计 N 次工具调用，turn 收尾审查一次会话；0 = 不再自动触发（仍可手动 curate）。审查会起一个后台 agent，消耗 token。 / Tool calls between session reviews. Each review is a background agent and spends tokens.',
    ),
  reviewEnabled: z
    .boolean()
    .default(true)
    .description('会话审查总开关。关掉后只有 curator 定时维护。 / Master switch for automatic session reviews.'),
  reviewDryRun: z
    .boolean()
    .default(false)
    .description('只出审查报告、不改技能。 / Review writes reports only, never edits skills.'),
  reviewInput: z
    .string()
    .default('auto')
    .description('审查输入：auto = 短会话继承、长会话蒸馏；seed = 强制继承；distill = 强制蒸馏。 / auto | seed | distill.'),
  auxProvider: z
    .string()
    .default('')
    .description('后台维护的辅助模型 provider；留空 = 跟随当前会话模型。 / Aux provider for background passes; empty = follow the session model.'),
  auxModel: z
    .string()
    .default('')
    .description('后台维护的辅助模型；留空 = 跟随当前会话（可能很贵）。填便宜的小模型可显著降低后台成本。 / Aux model; empty = session model. A cheap model here is the biggest cost lever.'),
  dailyTokenBudget: z
    .number()
    .default(2_000_000)
    .min(0)
    .step(100_000)
    .description('审查 + curator 共用的每日 token 上限（UTC 日切）；0 = 不限。 / Shared daily token cap; 0 = unlimited.'),
  reviewStaging: z
    .boolean()
    .default(true)
    .description('后台改「用户手写」技能，或整篇重写 / 删支撑文件 / 改 name·description·when_to_use 时，先进 .curator/pending/，等面板批准；已纳管技能的普通补丁直接落盘，靠账本撤销。 / Stage user-authored skills and shape-changing edits for approval; incremental patches to agent-managed skills land directly and stay undoable from the ledger.'),
  autoManageSkills: z
    .boolean()
    .default(false)
    .description(
      '把可写根里没有 origin 的既有技能自动纳管为「Agent 创建」（会进入自动归档范围）。默认关闭：新装插件不接管你原有的技能。 / Adopt unmarked skills in writable roots. Off by default so an install never seizes skills you wrote.',
    ),
  userOwnedSkills: z
    .array(z.string())
    .default([])
    .description('永不自动纳管的技能名。 / Skill names that must never be auto-managed.'),
  curatorEnabled: z
    .boolean()
    .default(true)
    .description('空闲时自动跑技能库维护：先零 token 巡检，再按间隔做 LLM 复盘。 / Idle-time library maintenance (deterministic pass + periodic LLM pass).'),
  curatorDryRun: z
    .boolean()
    .default(true)
    .description('curator 的 LLM 复盘只出报告；要它真改库改成 false。 / Curator LLM pass reports only unless set to false.'),
  curatorIntervalHours: z
    .number()
    .default(168)
    .min(1)
    .step(1)
    .description('两次 LLM 复盘的最小间隔（小时）。 / Hours between curator LLM passes.'),
  curatorMinIdleMinutes: z
    .number()
    .default(120)
    .min(0)
    .step(1)
    .description('先空闲多少分钟才动手。 / Idle minutes required before a curator pass.'),
  // ——— advanced / rarely tuned: kept out of the form ———
  skillsDir: z.string().default('').hidden().description('用户级技能根；空 = $DSH_HOME/skills。'),
  reviewCooldownMinutes: z.number().default(30).min(0).step(1).hidden(),
  reviewMaxWritesPerSkill: z.number().default(2).min(0).step(1).hidden(),
  reviewDistillMaxChars: z.number().default(20_000).min(0).step(1).hidden(),
  reviewDistillAboveTokens: z.number().default(120_000).min(0).step(1).hidden(),
  reviewSeed: z.boolean().default(true).hidden(),
  reviewSeedMaxEvents: z.number().default(0).min(0).step(1).hidden(),
  reviewSeedMaxInputTokens: z.number().default(800_000).min(0).step(1000).hidden(),
  reviewSeedAttempts: z.number().default(3).min(1).step(1).hidden(),
  reviewSeedRetryDelayMs: z.number().default(500).min(0).step(100).hidden(),
  reviewDegrade: z.boolean().default(true).hidden(),
  reviewDegradeMaxMessages: z.number().default(24).min(1).step(1).hidden(),
  reviewWaitMs: z.number().default(120_000).min(0).step(1000).hidden(),
  reviewProvider: z.string().default('').hidden(),
  reviewModel: z.string().default('').hidden(),
  curatorProvider: z.string().default('').hidden(),
  curatorModel: z.string().default('').hidden(),
  reviewStageUseCount: z.number().default(8).min(0).step(1).hidden(),
  curatorIgnoreActivity: z.boolean().default(false).hidden(),
  curatorBackupKeep: z.number().default(5).min(1).step(1).hidden(),
  curatorManage: z.string().default('plugin').hidden(),
  curatorLifecycle: z.boolean().default(true).hidden(),
  lifecycleIntervalHours: z.number().default(24).min(1).step(1).hidden(),
  staleAfterDays: z.number().default(14).min(1).step(1).hidden(),
  archiveAfterDays: z.number().default(30).min(1).step(1).hidden(),
  archiveGraceDays: z.number().default(7).min(1).step(1).hidden(),
  ledger: z.boolean().default(true).hidden(),
  ledgerMaxBytes: z.number().default(5_000_000).min(0).step(100_000).hidden(),
  seedSelfTest: z
    .boolean()
    .default(false)
    .hidden()
    .description('启动 20 秒后跑一次 seed 探针（调试用，会扫最新会话并挂载/删除一个 fork）。'),
})

export function apply(ctx, config = {}) {
  const userRoot = defaultRoot(config)
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')

  const guidance = config.guidance !== false
  const keepSetting = Number(config?.curatorBackupKeep ?? 5)
  const backupKeep = Number.isFinite(keepSetting) && keepSetting > 0 ? keepSetting : 5

  // The creation nudge. `creationNudgeInterval` is hermes' own key and means
  // the same thing there: every N tool-calling iterations, a turn that closes
  // hands the recent conversation to a background reviewer. 15 rather than
  // hermes' 10: pure read/search turns rarely produce a procedure worth saving,
  // and every pass that finds nothing still pays for a fork.
  const reviewEnabled = config?.reviewEnabled !== false
  const reviewIntervalSetting = Number(config?.creationNudgeInterval ?? 15)
  const reviewInterval = Number.isFinite(reviewIntervalSetting) ? reviewIntervalSetting : 15
  const reviewDryRun = config?.reviewDryRun === true
  const reviewWaitMsSetting = Number(config?.reviewWaitMs ?? 120_000)
  const reviewWaitMs = Number.isFinite(reviewWaitMsSetting) && reviewWaitMsSetting >= 0 ? reviewWaitMsSetting : 120_000
  // Hermes replays the full snapshot and bounds input by tokens. Keep the raw
  // event cap as an optional escape hatch; 0 means unlimited events.
  const reviewSeedEnabled = config?.reviewSeed !== false
  const reviewSeedMaxEventsSetting = Number(config?.reviewSeedMaxEvents ?? 0)
  const reviewSeedMaxEvents =
    Number.isFinite(reviewSeedMaxEventsSetting) && reviewSeedMaxEventsSetting >= 0 ? reviewSeedMaxEventsSetting : 0
  const reviewSeedMaxInputTokensSetting = Number(config?.reviewSeedMaxInputTokens ?? 800_000)
  const reviewSeedMaxInputTokens =
    Number.isFinite(reviewSeedMaxInputTokensSetting) && reviewSeedMaxInputTokensSetting > 0
      ? reviewSeedMaxInputTokensSetting
      : 800_000
  const reviewSeedAttemptsSetting = Number(config?.reviewSeedAttempts ?? 3)
  const reviewSeedAttempts = Number.isFinite(reviewSeedAttemptsSetting) && reviewSeedAttemptsSetting >= 1
    ? Math.floor(reviewSeedAttemptsSetting)
    : 3
  const reviewSeedRetryDelayMsSetting = Number(config?.reviewSeedRetryDelayMs ?? 500)
  const reviewSeedRetryDelayMs = Number.isFinite(reviewSeedRetryDelayMsSetting) && reviewSeedRetryDelayMsSetting >= 0
    ? reviewSeedRetryDelayMsSetting
    : 500
  // Past the seed budget the pass degrades instead of skipping: the harness'
  // compaction summary plus the newest messages, with the same strict tool
  // boundary — a seeded fork keeps only skill_manage too now.
  const reviewDegrade = config?.reviewDegrade !== false
  const reviewDegradeMaxMessagesSetting = Number(config?.reviewDegradeMaxMessages ?? 24)
  const reviewDegradeMaxMessages =
    Number.isFinite(reviewDegradeMaxMessagesSetting) && reviewDegradeMaxMessagesSetting > 0
      ? Math.floor(reviewDegradeMaxMessagesSetting)
      : 24
  // A long session used to hand itself to the reviewer on every turn boundary
  // once the counter filled: three to five passes over the same conversation,
  // each free to append another section. A cooldown makes the nudge a cadence
  // rather than a loop.
  const reviewCooldownMinutesSetting = Number(config?.reviewCooldownMinutes ?? 30)
  const reviewCooldownMs = Number.isFinite(reviewCooldownMinutesSetting) && reviewCooldownMinutesSetting >= 0
    ? reviewCooldownMinutesSetting * 60_000
    : 30 * 60_000
  // Per review pass, one skill may be touched this many times. Beyond that the
  // reviewer is snowballing a single skill instead of reviewing the library.
  const reviewMaxWritesSetting = Number(config?.reviewMaxWritesPerSkill ?? 2)
  const reviewMaxWritesPerSkill = Number.isFinite(reviewMaxWritesSetting) && reviewMaxWritesSetting >= 0
    ? Math.floor(reviewMaxWritesSetting)
    : 2
  // `plugin` is the hermes default: only skills the agent owns are the
  // curator's to delete or rewrite.
  const curatorManage = config?.curatorManage === 'all' ? 'all' : 'plugin'
  // Opt-in, not opt-out: a fresh install must not seize skills the user wrote or
  // imported. With the default off, a writable-root skill without `origin` stays
  // external/read-only until someone adopts it from the panel. Users who want the
  // hermes-style auto-adoption can turn it on in the plugin settings.
  const autoManageSkills = config?.autoManageSkills === true
  const userOwnedSetting = config?.userOwnedSkills
  // No built-in exceptions: user-owned names are whatever this profile declares.
  const userOwnedSkills = new Set(
    (Array.isArray(userOwnedSetting)
      ? userOwnedSetting
      : typeof userOwnedSetting === 'string'
        ? userOwnedSetting.split(',')
        : []
    )
      .map((value) => String(value).trim())
      .filter((value) => value !== ''),
  )
  // Deterministic, zero-token lifecycle (archive idle agent-created skills).
  const curatorLifecycle = config?.curatorLifecycle !== false
  const lifecycleHoursSetting = Number(config?.lifecycleIntervalHours ?? 24)
  const lifecycleHours = Number.isFinite(lifecycleHoursSetting) && lifecycleHoursSetting > 0 ? lifecycleHoursSetting : 24
  const staleAfterDaysSetting = Number(config?.staleAfterDays ?? 14)
  const staleAfterDays = Number.isFinite(staleAfterDaysSetting) && staleAfterDaysSetting > 0 ? staleAfterDaysSetting : 14
  const archiveAfterDaysSetting = Number(config?.archiveAfterDays ?? 30)
  const archiveAfterDays = Number.isFinite(archiveAfterDaysSetting) && archiveAfterDaysSetting > 0 ? archiveAfterDaysSetting : 30
  const archiveGraceDaysSetting = Number(config?.archiveGraceDays ?? 7)
  const archiveGraceDays = Number.isFinite(archiveGraceDaysSetting) && archiveGraceDaysSetting > 0 ? archiveGraceDaysSetting : 7
  const ledgerEnabled = config?.ledger !== false
  const ledgerMaxBytesSetting = Number(config?.ledgerMaxBytes ?? 5_000_000)
  // 0 (or any non-positive value) disables trimming; the audit log keeps everything.
  configureLedger({ maxBytes: Number.isFinite(ledgerMaxBytesSetting) ? ledgerMaxBytesSetting : 5_000_000 })

  // ── review input shape and cost ─────────────────────────────────────────
  // `auto` seeds a short session and distils a long one; `seed` and `distill`
  // force a shape. The seed path was measured cold (cacheReadTokens = 0), so
  // distillation is the default for long sessions and for an auxiliary route.
  const reviewInput = ['auto', 'seed', 'distill'].includes(config?.reviewInput) ? config.reviewInput : 'auto'
  const reviewDistillMaxCharsSetting = Number(config?.reviewDistillMaxChars ?? 20_000)
  const reviewDistillMaxChars = Number.isFinite(reviewDistillMaxCharsSetting) && reviewDistillMaxCharsSetting > 0
    ? Math.floor(reviewDistillMaxCharsSetting)
    : 20_000
  const reviewDistillAboveSetting = Number(config?.reviewDistillAboveTokens ?? 120_000)
  const reviewDistillAboveTokens = Number.isFinite(reviewDistillAboveSetting) && reviewDistillAboveSetting > 0
    ? reviewDistillAboveSetting
    : 120_000
  const auxRoute = modelRoute(config?.auxProvider, config?.auxModel)
  const reviewRoute = modelRoute(config?.reviewProvider, config?.reviewModel) ?? auxRoute
  const curatorRoute = modelRoute(config?.curatorProvider, config?.curatorModel) ?? auxRoute
  const dailyBudgetSetting = Number(config?.dailyTokenBudget ?? 2_000_000)
  const dailyTokenBudget = Number.isFinite(dailyBudgetSetting) && dailyBudgetSetting >= 0 ? dailyBudgetSetting : 2_000_000

  // ── staged approvals ────────────────────────────────────────────────────
  // A background pass may edit its own skills directly; a human-authored skill,
  // or an edit that redefines an agent-managed skill's shape (whole-body
  // rewrite, removed supporting file, changed trigger fields), is proposed
  // instead. The same rule applies to the curator, which is the case
  // `curatorManage: plugin` does not cover after an explicit adopt.
  const reviewStaging = config?.reviewStaging !== false
  const stageUseSetting = Number(config?.reviewStageUseCount ?? 8)
  // 0 is a meaningful value (the high-use guard is off), so it must not fall
  // back to the default: only a non-numeric setting does.
  const reviewStageUseCount = Number.isFinite(stageUseSetting) && stageUseSetting >= 0 ? Math.floor(stageUseSetting) : 8
  const reviewCounters = new Map()
  const reviewsRunning = new Set()
  const reviewLastRun = new Map()
  /** Loaded skills per session, for clean/friction outcome signals. */
  const sessionLoads = new Map()

  /** Provenance migration options, shared by every reconcile call. */
  const reconcileOptions = {
    autoManageSkills,
    userOwnedSkills: [...userOwnedSkills],
  }

  /** Reconcile one root with this profile's provenance policy. */
  async function reconcile(root) {
    return reconcileUsage(root, reconcileOptions)
  }

  /** Migrate a root at most once per process; cheap after the first call. */
  const ensuredRoots = new Set()
  async function ensureRoot(root) {
    if (typeof root !== 'string' || root === '' || ensuredRoots.has(root)) return
    ensuredRoots.add(root)
    try {
      await reconcile(root)
    } catch (error) {
      ensuredRoots.delete(root)
      ctx.logger?.warn?.('skill-manage: provenance migration failed under %s: %s', root, error?.message ?? error)
    }
  }

  /**
   * Resolve the directories this call may touch.
   * @param exec - tool execution context.
   * @param scope - `user` or `project`.
   * @returns roots plus the cwd the harness would use.
   */
  async function targets(exec, scope) {
    const workingDirectory = ctx.get('workingDirectory')
    let cwd
    if (workingDirectory !== undefined && exec.agent !== undefined) {
      try {
        cwd = await workingDirectory.ensure(exec.agent, exec.signal)
      } catch {
        cwd = undefined
      }
    }
    const projectRoot = await projectSkillsRoot(cwd)
    const chosen = chooseRoot({ scope, projectRoot, userRoot })
    await ensureRoot(chosen.root)
    return { ...chosen, cwd, projectRoot }
  }

  /**
   * Resolve the bundle directory a catalog name refers to.
   *
   * Discovery keys on the frontmatter `name`, not the directory, so an imported
   * or renamed bundle can be listed under a name its directory does not carry.
   * Looking it up by directory alone would make exactly those skills
   * unmaintainable — the catalog would offer a name this tool then denies.
   * @param root - skills root.
   * @param name - validated skill name.
   * @returns the absolute bundle directory.
   */
  async function resolveBundle(root, name) {
    const direct = skillDirectory(root, name)
    try {
      await stat(join(direct, 'SKILL.md'))
      return direct
    } catch {
      // not under a matching directory name; scan the frontmatter names below
    }
    for (const bundle of await listBundles(root)) {
      const summary = await readSummary(root, bundle)
      if (summary.problem === undefined && summary.name === name) return join(root, bundle)
    }
    throw new Error(`no skill named "${name}" in ${root}`)
  }

  /** Which kind of caller made this tool call. */
  function actorOf(exec) {
    const id = exec?.agent?.id
    if (typeof id !== 'string' || id === '') return 'system'
    if (id.startsWith('session-skill-curator-')) return 'curator'
    if (id.startsWith('session-skill-review-')) return 'review'
    return 'agent'
  }

  /** Provenance recorded when a skill is created. */
  function originOf(actor) {
    return actor === 'review' || actor === 'curator' ? ORIGIN_AGENT_REVIEW : ORIGIN_AGENT_CHAT
  }

  async function bundlePresent(root, name) {
    try {
      await resolveBundle(root, name)
      return true
    } catch {
      return false
    }
  }

  /**
   * Find the root that actually holds a name, preferring the requested scope.
   * A catalog name can live in either root, and `patch` used to assume `user`.
   */
  async function findSkillRoot(exec, name, scope = 'user') {
    const primary = await targets(exec, scope)
    if (await bundlePresent(primary.root, name)) return primary
    const secondary = await targets(exec, scope === 'project' ? 'user' : 'project')
    if (secondary.root !== primary.root && (await bundlePresent(secondary.root, name))) return secondary
    return undefined
  }

  /** Current protection/provenance state of one skill in one root. */
  async function usageEntry(root, name) {
    return (await readUsage(root))[name] ?? {}
  }

  /**
   * Apply one protection/provenance action and record it.
   * Shared by the tool and the Web panel so both enforce the same rules.
   */
  async function applyStateAction(root, name, action, actor) {
    const record = await usageEntry(root, name)
    // `null` (not `undefined`) means "this field was absent": JSON drops
    // undefined object properties, so a pin revert would look like a no-op.
    const before = {
      pinned: record.pinned === true ? true : null,
      locked: record.locked === true ? true : null,
      origin: typeof record.origin === 'string' ? record.origin : null,
    }
    const after = {}
    if (action === 'pin') after.pinned = true
    if (action === 'unpin') after.pinned = null
    if (action === 'lock') after.locked = true
    if (action === 'unlock') after.locked = null
    if (action === 'adopt') {
      if (userOwnedSkills.has(name)) {
        throw new Error(
          `skill "${name}" is configured as user-owned; remove it from userOwnedSkills before adopting it, otherwise the next reconcile would put it straight back to user.`,
        )
      }
      if (isManagedOrigin(record)) {
        throw new Error(
          `skill "${name}" is already managed (origin: ${record.origin}); adopt is only for a user-owned or external skill.`,
        )
      }
      after.origin = ORIGIN_ADOPTED
    }
    if (action === 'unadopt') {
      if (!isManagedOrigin(record)) {
        throw new Error(
          `skill "${name}" is neither agent-created nor adopted (origin: ${record.origin ?? 'external'}), so there is nothing to revoke.`,
        )
      }
      // An explicit user-owned marker, not a deleted field: with autoManage on,
      // a deleted origin would be re-migrated to agent-created on the next read.
      after.origin = ORIGIN_USER
    }
    await mutateUsage(root, (usage, now) => {
      const entry = usage[name] ?? (usage[name] = { created_at: new Date(now).toISOString() })
      for (const [key, value] of Object.entries(after)) {
        if (value === undefined || value === null) delete entry[key]
        else entry[key] = value
      }
    })
    await ledgerOp(() => recordStateChange(root, { actor, action, skill: name, before, after }))
    return action === 'pin'
      ? `${name} pinned: protected from delete and archive.`
      : action === 'unpin'
        ? `${name} unpinned.`
        : action === 'lock'
          ? `${name} locked: no tool action may change it until unlock.`
          : action === 'unlock'
            ? `${name} unlocked.`
            : action === 'adopt'
              ? `${name} adopted: the curator may now maintain it.`
              : `${name} is now marked user-owned: the curator will not touch it, and auto-management will not re-adopt it.`
  }

  /**
   * Refuse a mutation the library says is off-limits.
   *
   * This is the enforcement side of pin/lock and of the curator's scope: the
   * prompt asks nicely, but a lock that only lives in prose is not a lock.
   */
  async function assertMutable(root, name, action, actor) {
    const entry = await usageEntry(root, name)
    if (entry.locked === true) {
      throw new Error(
        `skill "${name}" is locked: no tool action may change it. If this is intended, the user must run action=unlock first.`,
      )
    }
    if (entry.pinned === true && (action === 'delete' || action === 'archive')) {
      throw new Error(`skill "${name}" is pinned: the user must run action=unpin before it can be ${action === 'delete' ? 'deleted' : 'archived'}.`)
    }
    // Deleting or archiving a protected/high-use skill is a human decision.
    // Edits can be staged; removal has no staged form, so it is refused outright
    // for a background pass rather than relying on the prompt. This stays
    // separate from the staging tier: staging is about how much an edit
    // redefines the skill, while removal is about whether anything is left.
    if (
      (actor === 'review' || actor === 'curator') &&
      (action === 'delete' || action === 'archive') &&
      (!isManagedOrigin(entry) || isHighUse(entry))
    ) {
      throw new Error(
        `${action} of "${name}" is a human decision: a background pass may propose edits, but removing a user-authored or heavily used skill is not automatic. Ask the user to run it.`,
      )
    }
    if (action !== 'create' && actor === 'curator' && curatorManage !== 'all' && !isManagedOrigin(entry, curatorManage)) {
      // A proposal is not a mutation: with staging on, the curator may write a
      // pending record for a skill it does not own, because a human decides.
      // Deleting or archiving still has no staged form, so it stays refused.
      if (reviewStaging && (action === 'patch' || action === 'rewrite' || action === 'write_file' || action === 'remove_file')) return
      throw new Error(
        `skill "${name}" was not created by an agent, so the curator may not change it; a human can run action=adopt first, or set curatorManage: all.`,
      )
    }
  }

  /** One review pass may touch a single skill only so many times. */
  function assertReviewWriteBudget(exec, name, action) {
    if (action !== 'patch' && action !== 'rewrite') return
    const id = exec?.agent?.id
    if (!isPluginSessionId(id) || !id.startsWith('session-skill-review-') || reviewMaxWritesPerSkill <= 0) return
    const used = reviewWrites.get(id)?.get(name) ?? 0
    if (used >= reviewMaxWritesPerSkill) {
      throw new Error(
        `this review already changed "${name}" ${used} time(s); fold the remaining change into one edit, or stop and report`,
      )
    }
  }

  function noteReviewWrite(exec, name, action) {
    if (action !== 'patch' && action !== 'rewrite') return
    const id = exec?.agent?.id
    if (!isPluginSessionId(id) || !id.startsWith('session-skill-review-') || reviewMaxWritesPerSkill <= 0) return
    const counts = reviewWrites.get(id) ?? new Map()
    counts.set(name, (counts.get(name) ?? 0) + 1)
    reviewWrites.set(id, counts)
  }

  /**
   * Record that a skill loaded earlier in this session has just been edited.
   * The load was stale, misleading, or incomplete — that is what friction means.
   * One edit consumes the load so a burst of patches cannot inflate the number.
   */
  async function noteFriction(exec, name) {
    const id = exec?.agent?.id
    if (typeof id !== 'string' || id === '') return
    const loads = sessionLoads.get(id)
    const root = loads?.get(name)
    if (root === undefined) return
    loads.delete(name)
    try {
      await mutateUsage(root, (usage, now) => bumpFriction(usage, name, now))
    } catch {
      // outcome telemetry never fails the edit it describes
    }
  }

  /** Record a ledger entry, best effort: audit must not fail the write it audits. */
  async function ledgerOp(operation) {
    if (!ledgerEnabled) return undefined
    try {
      return await operation()
    } catch (error) {
      ctx.logger?.warn?.('skill-manage: ledger write failed: %s', error?.message ?? error)
      return undefined
    }
  }

  /**
   * A skill that has been loaded this many times is load-bearing: sessions this
   * pass cannot see depend on it. 0 disables the threshold entirely.
   */
  function isHighUse(entry) {
    return reviewStageUseCount > 0 && (entry?.use_count ?? 0) >= reviewStageUseCount
  }

  /**
   * Why a background edit of this skill must be reviewed before it lands.
   *
   * The tier is about who wrote the skill and how much the edit can redefine
   * it — never about popularity. A heavily loaded skill that the agent itself
   * maintains is exactly the one that accumulates small corrections all day;
   * gating every paragraph on a human click does not protect it, it trains the
   * user to approve without reading. What does need a human is the shape of the
   * skill: a whole-body rewrite, a removed supporting file, or a patch to the
   * trigger fields, because those silently change when the skill loads.
   *
   * @param entry - the usage row.
   * @param action - the requested action.
   * @param facts - `frontmatter`: the patch changes name/description/when_to_use.
   */
  function protectionTier(entry, action, facts = {}) {
    if (!isManagedOrigin(entry)) return 'user-authored'
    if (action === 'rewrite' || action === 'remove_file') return 'structural'
    if (action === 'patch' && facts.frontmatter === true) return 'frontmatter'
    return undefined
  }

  /**
   * Whether this call is a background pass that must respect the staging gate.
   *
   * A direct tool call (the user's own turn, or the agent acting on an explicit
   * request) is never staged: the person in the loop is already the person
   * asking.
   */
  function backgroundEditStaging(actor) {
    return reviewStaging && (actor === 'review' || actor === 'curator')
  }

  /**
   * The text a background edit should be computed against.
   *
   * Staged proposals never touch the live file, so a second edit in the same
   * pass would be written against bytes that the first proposal is going to
   * replace. Reading through the newest proposal for this file keeps the queue
   * ordered: each record's before-state is the previous record's after-state,
   * and approving them in order always lands.
   *
   * @param root - the skills root.
   * @param file - the file about to be written.
   * @param liveText - what is on disk right now.
   * @returns the text to compute from, whether it came from a proposal, and the
   *   tier that proposal was queued under.
   */
  async function stagedBaseText(root, file, liveText) {
    if (!reviewStaging) return { text: liveText, staged: false }
    let head
    try {
      head = await pendingHead(root, file)
    } catch {
      return { text: liveText, staged: false }
    }
    if (head === undefined) return { text: liveText, staged: false }
    if (typeof head.after !== 'string') return { text: liveText, staged: false }
    if (head.before !== liveText) return { text: liveText, staged: false }
    return { text: head.after, staged: true, tier: head.tier, dependsOn: head.id }
  }

  /**
   * Put one proposed background edit aside for human approval.
   * @returns the perform() outcome carrying the staged flag.
   */
  async function queueChange({ root, actor, action, skill, file, before, after, scope, tier, reason, patch, dependsOn }) {
    const record = await stageFileChange(root, {
      actor,
      action,
      skill,
      file,
      before,
      after,
      scope,
      tier,
      reason,
      patch,
      dependsOn,
    })
    return {
      staged: true,
      text: [
        `Queued ${action} for "${skill}" as pending change ${record.id}; the live file was not changed.`,
        `Reason: ${stageReason(tier, action)}. A human can approve or reject it from the Skill Manager panel.`,
        'Do not retry this edit; finish the survey and report the proposal.',
      ].join('\n'),
    }
  }

  /** One sentence saying why this tier is waiting for a human. */
  function stageReason(tier, action) {
    if (tier === 'user-authored') return 'the skill is user-authored, so a human decides what its text says'
    if (tier === 'frontmatter') return 'the patch changes the name / description / when_to_use, which is what decides whether the skill loads'
    if (action === 'remove_file') return 'removing a supporting file is not an incremental correction'
    return 'replacing the whole body is not an incremental correction'
  }

  /**
   * Load one installed skill bundle and its body.
   * @param root - the root that holds it.
   * @param name - validated skill name.
   * @returns the absolute file, directory, and parsed document.
   */
  async function load(root, name) {
    const directory = await resolveBundle(root, name)
    const file = join(directory, 'SKILL.md')
    const text = await readFile(file, 'utf8')
    const parsed = parseFrontmatter(text)
    if (parsed === undefined) throw new Error(`skill "${name}" has no readable frontmatter`)
    return { directory, file, text, parsed }
  }

  /**
   * Validate a rendered document by reading it back.
   *
   * The harness skips a bundle whose frontmatter it cannot read, and it skips it
   * silently, so a rendering mistake must surface here as an error — never as a
   * skill that was "written successfully" and then never appears.
   * @param rendered - the document about to be written.
   * @param input - the fields it was rendered from.
   */
  function assertReadable(rendered, input) {
    const back = parseFrontmatter(rendered)
    if (back === undefined || back.name !== input.name || back.description !== normalizeScalar(input.description)) {
      throw new Error('refusing to write: the rendered frontmatter does not read back unchanged (this is a plugin bug)')
    }
  }

  /** Create a new skill document; never overwrites an existing bundle. */
  async function writeNewDoc(directory, file, input, findings) {
    const rendered = renderSkill(input)
    assertReadable(rendered, input)
    await mkdir(directory, { recursive: true })
    try {
      await createFile(file, rendered)
    } catch (error) {
      if (error?.code === 'EEXIST') {
        // The pre-flight `stat` loses a race that this one cannot: the file is
        // published by a link that fails when the target appeared first.
        throw new Error(
          `a skill named "${input.name}" already exists at ${file}; use patch to refine it or rewrite to replace its body`,
        )
      }
      throw error
    }
    return receipt(file, input, findings)
  }

  /**
   * The mechanical half of a review pass: what a deterministic scan can prove.
   * Shared by the `curate` action and the idle schedule so both see one truth.
   *
   * The curator used to be blind to time and to churn: it saw duplicates and
   * long descriptions but nothing about a skill nobody had opened in months, or
   * one edited forty times and loaded twice. Those are the two rows that actually
   * decide whether the library is healthy.
   *
   * @param root - the skills root to read.
   * @returns finding lines, most actionable first.
   */
  async function findingsFor(root) {
    const summaries = []
    for (const bundle of await listBundles(root)) summaries.push(await readSummary(root, bundle, { references: true }))
    // Reconcile before reporting: a usage row for a skill that is gone would
    // otherwise be fed to the curator as if it described the live library. This
    // also applies the provenance policy, so the report sees the same origins
    // the tool and the panel see.
    const names = await reconcile(root)
    const usage = await readUsage(root)
    const now = Date.now()
    const lines = [...reviewCatalog(summaries)]

    const plan = lifecyclePlan(names, usage, {
      now,
      staleDays: staleAfterDays,
      archiveDays: archiveAfterDays,
      graceDays: archiveGraceDays,
    })
    const idle = plan.rows
      .filter((row) => row.idleDays >= staleAfterDays)
      .sort((left, right) => right.idleDays - left.idleDays)
      .slice(0, 8)
    if (idle.length > 0) {
      lines.push(
        `Idle (least recently used first): ${idle.map((row) => `${row.name} ${row.idleDays}d`).join(', ')} — idleness is a reason to archive, not to rewrite`,
      )
    }
    if (plan.candidates.length > 0) {
      lines.push(
        `Lifecycle will archive on its next pass (pinned/locked/new skills are exempt): ${plan.candidates.map((row) => `${row.name} ${row.idleDays}d`).join(', ')}`,
      )
    }
    if (plan.graceSkipped.length > 0) {
      lines.push(`New skills still inside the ${archiveGraceDays}d grace window: ${plan.graceSkipped.join(', ')}`)
    }

    const churn = churnRows(names, usage, { limit: 5 })
    if (churn.length > 0) {
      lines.push(
        `High churn / low use: ${churn.map((row) => `${row.name} (${row.patches} patches, ${row.uses} loads)`).join(', ')} — consolidate these instead of appending another section`,
      )
    }

    const packages = summaries.filter((summary) => (summary.references ?? 0) >= 10)
    if (packages.length > 0) {
      lines.push(
        `Packages (supporting files must travel with SKILL.md): ${packages.map((summary) => `${summary.name} (${summary.references} files)`).join(', ')}`,
      )
    }

    const managed = names.filter((name) => isManagedOrigin(usage[name] ?? {}, curatorManage))
    const external = names.filter((name) => !isManagedOrigin(usage[name] ?? {}, curatorManage))
    const externalShown = external.slice(0, 12)
    lines.push(
      `Curator scope: ${curatorManage}. Managed (agent-created): ${managed.length}. Not managed (user/external — do not delete or rewrite): ${
        external.length === 0
          ? 'none'
          : `${externalShown.join(', ')}${external.length > externalShown.length ? `, ...and ${external.length - externalShown.length} more` : ''}`
      }`,
    )

    // Deciding what to keep needs a price, not just a count. Every description
    // rides in every request, so the catalog has a per-step cost of its own.
    const cost = catalogCost(summaries)
    if (cost.skills > 0) {
      lines.push(
        `Catalog cost: ~${cost.tokens} tokens per request for ${cost.skills} name+description line(s) (${Math.round(cost.chars / 1024)} KB). A skill that never loads still pays this every step.`,
      )
    }

    // Never-loaded skills are where a bad trigger hides. Diagnose the line, not
    // the body: an English body described in Chinese (or the reverse), a topic
    // with no "use when", or a description that overlaps a sibling.
    const unloaded = names
      .filter((name) => (usage[name]?.use_count ?? 0) === 0)
      .sort((left, right) => (usage[right]?.last_written_at ?? '').localeCompare(usage[left]?.last_written_at ?? ''))
      .slice(0, 6)
    for (const name of unloaded) {
      try {
        const { parsed } = await load(root, name)
        const findings = diagnoseRecall(
          { name, description: parsed.description, whenToUse: parsed.whenToUse, body: parsed.body },
          summaries,
        )
        for (const finding of findings) lines.push(`Recall risk (${name}): ${finding}`)
      } catch {
        // a bundle that cannot be read is already reported by reviewCatalog
      }
    }

    // Outcome attribution: repeated friction after an automatic edit is the
    // regression signal that a bare use_count cannot express.
    const regressions = regressionRows(names, usage, await readLedger(root), { minimum: 2 })

    return [
      ...lines,
      ...usageReport(names, usage, {
        limit: 5,
        now,
        staleDays: staleAfterDays,
        archiveDays: archiveAfterDays,
        regressions: regressions.map((row) => row.line),
      }).filter(
        (line) =>
          line.startsWith('Loaded but never patched') ||
          line.startsWith('Written but never loaded') ||
          line.startsWith('Friction') ||
          line.startsWith('Outcome signals') ||
          line.startsWith('Possible'),
      ),
    ]
  }

  /**
   * The deterministic maintenance pass: mark stale, archive due skills.
   *
   * Zero model calls, so it can run far more often than the LLM curator. It
   * never deletes: an archived skill leaves the discovered root but stays on
   * disk under `.archive/`, one `restore` away.
   *
   * @param root - the skills root.
   * @param options - `dryRun` and the actor recorded in the ledger.
   * @returns report lines plus what actually moved.
   */
  async function maintainLibrary(root, options = {}) {
    const names = await reconcile(root)
    const usage = await readUsage(root)
    const now = Date.now()
    const plan = lifecyclePlan(names, usage, {
      now,
      staleDays: staleAfterDays,
      archiveDays: archiveAfterDays,
      graceDays: archiveGraceDays,
    })
    const archived = []
    const failures = []
    if (options.dryRun !== true) {
      for (const candidate of plan.candidates) {
        try {
          await withWriteLock(async () => {
            const bundle = basename(await resolveBundle(root, candidate.name))
            await archiveSkill(root, bundle)
            let archivedAt
            await mutateUsage(root, (map, at) => {
              const entry = map[candidate.name] ?? (map[candidate.name] = {})
              archivedAt = new Date(at).toISOString()
              entry.archived_at = archivedAt
            })
            await ledgerOp(() =>
              recordBundleMove(root, {
                actor: options.actor ?? 'system',
                action: 'archive',
                skill: candidate.name,
                from: bundle,
                to: `.archive/${bundle}`,
                state: { before: { archived_at: null }, after: { archived_at: archivedAt ?? null } },
              }),
            )
          })
          archived.push(candidate.name)
        } catch (error) {
          failures.push(`${candidate.name}: ${error?.message ?? error}`)
        }
      }
    }

    const lines = [
      `${names.length} live skill(s); stale threshold ${staleAfterDays}d, archive threshold ${archiveAfterDays}d, grace ${archiveGraceDays}d.`,
    ]
    const stale = plan.rows.filter((row) => row.state === 'stale').sort((left, right) => right.idleDays - left.idleDays)
    if (stale.length === 0) lines.push('No stale skills.')
    else lines.push(`Stale: ${stale.map((row) => `${row.name} ${row.idleDays}d`).join(', ')}`)
    if (plan.candidates.length === 0) {
      lines.push(`Archive candidates: none.`)
    } else if (options.dryRun === true) {
      lines.push(`Would archive: ${plan.candidates.map((row) => `${row.name} ${row.idleDays}d`).join(', ')}`)
    } else {
      lines.push(archived.length === 0 ? 'Archive candidates: none moved.' : `Archived: ${archived.join(', ')}`)
    }
    if (plan.graceSkipped.length > 0) lines.push(`Inside the grace window: ${plan.graceSkipped.join(', ')}`)
    if (failures.length > 0) lines.push(`Could not archive: ${failures.join('; ')}`)
    const protectedRows = plan.rows.filter((row) => row.pinned || row.locked)
    if (protectedRows.length > 0) {
      lines.push(`Protected (pinned/locked, never auto-archived): ${protectedRows.map((row) => row.name).join(', ')}`)
    }
    return { lines, archived, plan, summary: `${archived.length} archived, ${stale.length} stale` }
  }

  const tool = {
    name: 'skill_manage',
    description: [
      'Create and maintain reusable skills. Use it when you worked out a multi-step procedure worth repeating, when you hit errors or dead ends and then found the path that works, or when the user corrected your approach and the correction should outlive this session.',
      'Actions: create (new skill), patch (targeted old_string/new_string edit), rewrite (replace the whole body), delete, write_file / remove_file (supporting files under the skill directory), show (the full SKILL.md of one skill), rollback (restore a whole pre-curate snapshot, or undo one change by ledger entry), list (what is installed and what this session can actually load), status (usage, idle time, churn, locks, snapshots, recent changes), curate (fork a background reviewer that merges copies and patches drift, then hands back a report), maintain (the zero-model-call lifecycle pass: mark stale, archive idle agent-created skills), pin / unpin (protect from delete and archive), lock / unlock (freeze against every tool change), archive / restore (move a skill in or out of .archive), adopt / unadopt (hand a user-owned skill to the agent, or take it back).',
      'Prefer patch over rewrite. Run list first so you extend an existing skill instead of shadowing it with a near-duplicate; a create that looks like an existing skill returns that match instead of writing.',
      'Use status when deciding what to improve: a skill loaded many times and never patched is where the real gain is, and it is invisible from the files. Use list with review: true to find copies and oversized bodies.',
      'Capture the generalizable rule and why it matters, never incident narration: no dates, PR numbers, commit hashes, session ids, or absolute paths from this machine.',
    ].join('\n'),
    // A full JSON Schema, not the compact property map this file used to declare.
    //
    // The registry forwards `parameters` to the provider verbatim — it does not
    // wrap a property map for you. That made the compact form a schema in its own
    // right, and a schema has one fatal detail here: its top-level key
    // `description` IS the JSON Schema keyword `description`, which must be a
    // string. In the compact form it held a parameter object instead. Tolerant
    // endpoints accepted it for months of calls; a strict one rejects the whole
    // request before the model sees it:
    //   Invalid schema for function 'skill_manage': {"type":"string",...} is not of type "string"
    // Full JSON Schema also restores the two things the compact form never
    // expressed: `action` marked required, and unknown arguments refused.
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          description: `One of: ${ACTIONS.join(', ')}.`,
        },
        name: {
          type: 'string',
          description:
            'Skill name, kebab-case (for example `pdf-table-extract`). Required for create/patch/rewrite/delete/write_file/remove_file/show/pin/unpin/lock/unlock/archive/restore/adopt/unadopt; not used by list/status/curate/maintain/rollback.',
        },
        description: {
          type: 'string',
          description: 'create/rewrite only: one line saying what the skill does and when to use it. This line is what the model picks from.',
        },
        when_to_use: {
          type: 'string',
          description: 'create/rewrite only: optional one-line trigger conditions, shown in the skill catalog summary.',
        },
        category: {
          type: 'string',
          description: 'create only: optional grouping label, stored in the frontmatter metadata. It does not create a subdirectory — the harness discovers bundles one level deep only.',
        },
        scope: {
          type: 'string',
          description:
            'create/delete/write_file/status/curate/maintain/rollback/pin/lock/archive/restore/adopt/unadopt: `user` (default, visible in every workspace) or `project` (this repository only, under .dsh/skills).',
        },
        content: {
          type: 'string',
          description: 'create: the Markdown body. rewrite: the replacement body. Do not include YAML frontmatter — this tool writes it.',
        },
        old_string: {
          type: 'string',
          description: 'patch: exact text to replace, including whitespace as it appears in the file.',
        },
        new_string: {
          type: 'string',
          description: 'patch: replacement text. Pass an empty string to delete the matched text.',
        },
        replace_all: {
          type: 'boolean',
          description: 'patch: replace every occurrence instead of requiring exactly one.',
        },
        file_path: {
          type: 'string',
          description: 'write_file/remove_file path, or show with a path to read one existing supporting file (for example references/api-notes.md).',
        },
        file_content: {
          type: 'string',
          description: 'write_file: the file contents.',
        },
        confirm_new: {
          type: 'boolean',
          description:
            'create only: set true to create despite an overlap warning. The first attempt against a likely duplicate returns that warning and writes nothing; read it, and reuse this flag only when the new skill is genuinely a different procedure.',
        },
        review: {
          type: 'boolean',
          description:
            'list only: add the maintenance report — near-duplicate clusters, skills that keep being loaded but never patched, and oversized bodies — with a suggested action per cluster.',
        },
        dry_run: {
          type: 'boolean',
          description: 'curate only: fork a reviewer that reports what it would change and changes nothing.',
        },
        snapshot: {
          type: 'string',
          description:
            'rollback only: which snapshot to restore — a directory name listed by status. Omit for the newest.',
        },
        entry: {
          type: 'string',
          description:
            'rollback only: a ledger entry id (or unique prefix) from status — undoes exactly that one change instead of restoring a whole snapshot.',
        },
      },
    },

    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },

    async execute(args, exec) {
      const outcome = await perform(args, exec)
      const text = typeof outcome === 'string' ? outcome : String(outcome?.text ?? '')
      const staged = typeof outcome === 'object' && outcome !== null && outcome.staged === true
      // Patch telemetry rides on the one path every successful write returns
      // through, so a new action cannot quietly skip it. A staged edit is a
      // proposal, not a write: counting it as a patch would make the maintenance
      // report describe a file that did not change.
      const action = String(args?.action ?? '').trim().toLowerCase()
      const requested = typeof args?.name === 'string' ? args.name.trim() : ''
      if (requested !== '' && WRITE_ACTIONS.has(action)) {
        try {
          const scope = args?.scope === 'project' ? 'project' : 'user'
          // The write resolved its own root; a project-skill patch must not be
          // counted in the user root, which is what split the counters before.
          const located = action === 'create' ? undefined : await findSkillRoot(exec, requested, scope)
          // A delete removes the row itself; a post-hoc `bumpPatch` would
          // recreate a record for a skill that no longer exists.
          if (located === undefined && action !== 'create') return { text }
          const root = located?.root ?? (await targets(exec, scope)).root
          const actor = actorOf(exec)
          if (!staged) {
            // Awaited: the write already landed, so a telemetry write that is
            // still in flight when the call returns is a count the next reader
            // cannot see.
            await mutateUsage(root, (usage, now) =>
              bumpPatch(usage, requested, now, action === 'create', { origin: originOf(actor), actor }),
            )
          }
          // A staged proposal still counts against the per-pass write budget:
          // otherwise one review could queue ten rewrites of the same skill.
          noteReviewWrite(exec, requested, action)
          // Outcome attribution: an edit right after a load is friction, whether
          // it landed or was staged for approval. One friction per load.
          if (action !== 'create') await noteFriction(exec, requested)
        } catch {
          // A root that cannot be resolved here has already failed the write.
        }
      }
      return { text }
    },
  }

  async function perform(args, exec) {
      const action = String(args?.action ?? '').trim().toLowerCase()
      const requested = typeof args?.name === 'string' ? args.name.trim() : ''

      if (action === 'rollback') {
        const scope = args?.scope === 'project' ? 'project' : 'user'
        const primary = await targets(exec, scope)
        const entryId = typeof args?.entry === 'string' ? args.entry.trim() : ''
        if (entryId !== '') {
          // One change, one undo. Restoring the whole snapshot for a bad edit to
          // one skill would also revert every good edit made after it. The entry
          // may live in either root, so search both before denying it.
          const secondary = await targets(exec, scope === 'project' ? 'user' : 'project')
          const roots = [primary, secondary].filter(
            (target, index, list) => list.findIndex((other) => other.root === target.root) === index,
          )
          let matched
          for (const target of roots) {
            const entry = await findLedgerEntry(target.root, entryId)
            if (entry !== undefined) {
              matched = { entry, root: target.root }
              break
            }
          }
          if (matched === undefined) {
            throw new Error(`no ledger entry matches ${JSON.stringify(entryId)} under ${roots.map((target) => target.root).join(' or ')}`)
          }
          const { entry, root } = matched
          if (typeof entry.skill === 'string' && entry.skill !== '') {
            await assertMutable(root, entry.skill, 'rollback', actorOf(exec))
          }
          const reverted = await withWriteLock(() => revertLedgerEntry(root, entryId))
          await reconcile(root)
          return [
            `Reverted ${reverted.entry.id} (${reverted.entry.action} ${reverted.entry.skill ?? ''}): ${reverted.description}.`,
            'The catalog refreshes on the next step.',
          ].join('\n')
        }
        const { root, source } = primary
        const chosen = typeof args?.snapshot === 'string' && args.snapshot.trim() !== '' ? args.snapshot.trim() : undefined
        // The whole tree is replaced here, so a concurrent write would land in a
        // directory that is about to be swapped out from under it.
        const result = await withWriteLock(() => restoreSnapshot(root, { snapshot: chosen, keep: backupKeep }))
        // A skill the restore removed must not keep a usage row, and one it
        // brought back must not inherit counts from a different file.
        await reconcile(root)
        const gone = result.replaced.filter((name) => !result.skills.includes(name))
        return [
          `Restored ${result.restored} over ${root} (${source}): ${result.skills.length} skill(s).`,
          gone.length === 0 ? '' : `Removed by the restore: ${gone.join(', ')}.`,
          `The tree it replaced was saved as ${result.safety} — restoring a restore is the same command.`,
          'For a single change, pass the `entry` id shown by status instead of a snapshot.',
          'The catalog refreshes on the next step.',
        ]
          .filter((line) => line !== '')
          .join('\n')
      }

      if (action === 'status') {
        const scope = args?.scope === 'project' ? 'project' : 'user'
        const primary = await targets(exec, scope)
        const secondary = await targets(exec, scope === 'project' ? 'user' : 'project')
        const show = [primary]
        if (secondary.root !== primary.root) show.push(secondary)
        const blocks = []
        for (const target of show) {
          const names = await reconcile(target.root)
          const usage = await readUsage(target.root)
          const lines = [`Skill usage under ${target.root} (${target.source})`, '']
          lines.push(
            ...usageReport(names, usage, {
              limit: 10,
              staleDays: staleAfterDays,
              archiveDays: archiveAfterDays,
            }),
          )
          const archived = await listArchived(target.root)
          lines.push('', archived.length === 0 ? 'Archive: empty.' : `Archive (action=restore brings one back): ${archived.join(', ')}`)
          const snapshots = await listSnapshots(target.root)
          lines.push(
            '',
            snapshots.length === 0 ? 'No snapshots yet.' : `${snapshots.length} snapshot(s): newest ${snapshots[snapshots.length - 1]}`,
          )
          const ledger = (await recentLedger(target.root, 20)).filter((entry) => entry.kind !== 'rollback').slice(0, 6)
          if (ledger.length > 0) {
            lines.push('', 'Recent changes (undo one with action=rollback entry=<id>):')
            for (const entry of ledger) {
              lines.push(`- ${entry.id} ${entry.action}${entry.skill === undefined ? '' : ` ${entry.skill}`} ${entry.at}`)
            }
          }
          blocks.push(lines.join('\n'))
        }
        return blocks.join('\n\n')
      }

      if (action === 'maintain') {
        const { root, source } = await targets(exec, args?.scope === 'project' ? 'project' : 'user')
        const maintenance = await maintainLibrary(root, {
          dryRun: isTrue(args?.dry_run),
          actor: actorOf(exec),
        })
        return [`Lifecycle pass over ${root} (${source})${isTrue(args?.dry_run) ? ' — dry run, nothing moved' : ''}.`, '', ...maintenance.lines].join('\n')
      }

      if (action === 'curate') {
        const { root, source, cwd, projectRoot } = await targets(exec, args?.scope === 'project' ? 'project' : 'user')
        const budget = await budgetStatus(root, { limit: dailyTokenBudget })
        if (!budget.ok) {
          throw new Error(
            `daily token budget exhausted (${budget.used}/${budget.limit}); the curator will run again after the UTC day resets, or raise dailyTokenBudget in the plugin config`,
          )
        }
        const receipt = await runCurator(ctx, {
          root,
          // Same cwd rule as the session review: the session's workspace, not
          // the host process's directory.
          cwd: typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd(),
          home,
          findings: await findingsFor(root),
          projectRoot,
          readOnly: isTrue(args?.dry_run),
          waitMs: 90_000,
          backupKeep,
          agentOptions: curatorRoute,
          dailyTokenBudget,
        })
        const head = `Curator pass ${receipt.finished ? 'finished' : 'still running'} (${source}).`
        const lines = [head, `Report: ${receipt.reportPath}`]
        if (receipt.report.trim().length > 0) lines.push('', receipt.report.trim())
        else {
          lines.push(
            '',
            'No report yet — the pass is still working. Read that file again in a minute; nothing else was changed by this call.',
          )
        }
        return lines.join('\n')
      }

      if (action === 'pin' || action === 'unpin' || action === 'lock' || action === 'unlock' || action === 'adopt' || action === 'unadopt') {
        if (!isSkillName(requested)) {
          throw new Error(`${action} requires a valid skill name (lowercase kebab-case)`)
        }
        const actor = actorOf(exec)
        // Protection and management scope are human decisions. A background
        // pass that could unlock, unpin, adopt, or un-adopt would be able to
        // undo exactly the guard that is supposed to stop it.
        if (
          (actor === 'curator' || actor === 'review') &&
          (action === 'adopt' || action === 'unadopt' || action === 'pin' || action === 'unpin' || action === 'lock' || action === 'unlock')
        ) {
          throw new Error(
            `${action} is a human decision: a background pass may not change protection or management scope. Ask the user to run it.`,
          )
        }
        const scope = args?.scope === 'project' ? 'project' : 'user'
        const located = await findSkillRoot(exec, requested, scope)
        if (located === undefined) {
          const { root } = await targets(exec, scope)
          throw new Error(`no skill named "${requested}" in ${root}`)
        }
        const { root } = located
        return applyStateAction(root, requested, action, actor)
      }

      if (action === 'archive') {
        if (!isSkillName(requested)) throw new Error('archive requires a valid skill name')
        const located = await findSkillRoot(exec, requested, args?.scope === 'project' ? 'project' : 'user')
        if (located === undefined) throw new Error(`no live skill named "${requested}" to archive`)
        await assertMutable(located.root, requested, 'archive', actorOf(exec))
        // The directory name is not always the catalog name (an imported bundle
        // can carry a different frontmatter name); move the directory that holds it.
        const bundle = basename(await resolveBundle(located.root, requested))
        await withWriteLock(async () => {
          await archiveSkill(located.root, bundle)
          let archivedAt
          await mutateUsage(located.root, (usage, now) => {
            const entry = usage[requested] ?? (usage[requested] = {})
            archivedAt = new Date(now).toISOString()
            entry.archived_at = archivedAt
          })
          await ledgerOp(() =>
            recordBundleMove(located.root, {
              actor: actorOf(exec),
              action: 'archive',
              skill: requested,
              from: bundle,
              to: `.archive/${bundle}`,
              state: { before: { archived_at: null }, after: { archived_at: archivedAt ?? null } },
            }),
          )
        })
        return `Archived "${requested}" into .archive (it leaves the catalog). Bring it back with action=restore.`
      }

      if (action === 'restore') {
        if (!isSkillName(requested)) throw new Error('restore requires a valid skill name')
        const scope = args?.scope === 'project' ? 'project' : 'user'
        // Both roots, always: an archived project skill is still restorable when
        // the caller did not spell out `scope: project`, exactly like archive/pin.
        const candidates = [
          await targets(exec, scope),
          await targets(exec, scope === 'project' ? 'user' : 'project'),
        ].filter((target, index, list) => list.findIndex((other) => other.root === target.root) === index)
        let found
        let archivedBundle
        for (const candidate of candidates) {
          const bundle = await findArchived(candidate.root, requested)
          if (bundle !== undefined) {
            found = candidate
            archivedBundle = bundle
            break
          }
        }
        if (found === undefined) {
          throw new Error(`"${requested}" is not in any .archive under ${candidates.map((target) => target.root).join(' or ')}`)
        }
        await withWriteLock(async () => {
          const previous = (await readUsage(found.root))[requested]?.archived_at ?? null
          await restoreArchivedSkill(found.root, archivedBundle)
          await mutateUsage(found.root, (usage) => {
            const entry = usage[requested]
            if (entry !== undefined) {
              delete entry.archived_at
            }
          })
          await ledgerOp(() =>
            recordBundleMove(found.root, {
              actor: actorOf(exec),
              action: 'restore',
              skill: requested,
              from: `.archive/${archivedBundle}`,
              to: archivedBundle,
              state: {
                before: { archived_at: previous ?? new Date().toISOString() },
                after: { archived_at: null },
              },
            }),
          )
        })
        return `Restored "${requested}" from .archive into ${found.root}. The catalog refreshes on the next step.`
      }

      if (action === 'list') {
        const { root, source, cwd } = await targets(exec, 'user')
        const installed = await listBundles(root)
        const lines = [`${installed.length} skill bundle(s) in ${root} (${source})`]
        if (installed.length === 0) lines.push('', 'None yet.')
        const usage = await readUsage(root)
        const tag = (entry) => {
          if (entry === undefined) return ''
          const tags = []
          if (entry.pinned === true) tags.push('pinned')
          if (entry.locked === true) tags.push('locked')
          if (typeof entry.origin === 'string' && entry.origin !== '') tags.push(entry.origin)
          const state = lifecycleState(entry, { staleDays: staleAfterDays, archiveDays: archiveAfterDays })
          if (state !== 'active') tags.push(state)
          return tags.length === 0 ? '' : `  · ${tags.join(', ')}`
        }
        const summaries = []
        const writableNames = new Set()
        const wantReferences = isTrue(args?.review)
        for (const bundle of installed) {
          const summary = await readSummary(root, bundle, { references: wantReferences })
          summaries.push(summary)
          writableNames.add(summary.name)
          lines.push(`${summaryLine(summary)}${tag(usage[summary.name])}`)
        }
        const projectRoot = (await targets(exec, 'project')).root
        if (projectRoot !== root) {
          const local = await listBundles(projectRoot)
          if (local.length > 0) {
            const localUsage = await readUsage(projectRoot)
            lines.push('', `${local.length} project-local bundle(s) in ${projectRoot}:`)
            for (const bundle of local) {
              const summary = await readSummary(projectRoot, bundle)
              writableNames.add(summary.name)
              lines.push(`${summaryLine(summary)}${tag(localUsage[summary.name])}`)
            }
          }
        }
        const archived = await listArchived(root)
        if (archived.length > 0) {
          lines.push('', `${archived.length} archived (out of the catalog; action=restore brings one back): ${archived.join(', ')}`)
        }
        // The session's catalog is wider than these two roots: built-in and
        // preset skills ride along in every prompt. Naming them stops the
        // reviewer from writing a second `dsh-doc` because `list` looked empty.
        const readOnly = (await readOnlySkills(ctx, cwd)).filter((skill) => !writableNames.has(skill.name))
        if (readOnly.length > 0) {
          lines.push('', `${readOnly.length} read-only skill(s) also visible in this session (built-in/preset; reuse instead of recreating):`)
          for (const skill of readOnly) lines.push(`- ${skill.name}: ${skill.description}`)
        }
        const bytes = summaries.reduce((sum, summary) => sum + (summary.bytes ?? 0), 0)
        lines.push('', `Catalog: ${summaries.length} loadable, ${Math.round(bytes / 1024)} KB of SKILL.md text.`)
        const heaviest = [...summaries].sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0)).slice(0, 3)
        if ((heaviest[0]?.bytes ?? 0) > 8000) {
          lines.push(
            `- heaviest: ${heaviest.map((entry) => `${entry.name} ${Math.round((entry.bytes ?? 0) / 1024)} KB`).join(', ')}`,
          )
        }
        if (summaries.length >= CATALOG_BUDGET) {
          lines.push(
            `- past ${CATALOG_BUDGET} skills the catalog competes with the work: delete or merge what stopped earning its place, every description rides in every session`,
          )
        }
        if (isTrue(args?.review)) {
          lines.push('', 'Maintenance review:')
          const report = reviewCatalog(summaries)
          if (report.length === 0) {
            lines.push('- nothing to merge or trim; every skill is loadable, distinct, and within size')
          } else {
            for (const finding of report) lines.push(`- ${finding}`)
            lines.push(
              '',
              'Act on these with patch (fold one into the other), rewrite (replace a body), or delete. Nothing here was changed.',
            )
          }
        }
        return lines.join('\n')
      }

      if (!isSkillName(requested)) {
        throw new Error(
          `invalid skill name ${JSON.stringify(requested)}: use lowercase kebab-case, starting with a letter (for example "pdf-table-extract")`,
        )
      }

      const scope = args?.scope === 'project' ? 'project' : 'user'
      // A catalog name may live in the project root even when the caller did not
      // say `scope: project`; resolving the holder first keeps patch/write_file
      // from denying a skill the catalog just offered. `create` has no holder,
      // so it stays on the requested root.
      const primary = await targets(exec, scope)
      const located = action === 'create' ? undefined : await findSkillRoot(exec, requested, scope)
      const { root, source, warning, cwd } = located ?? primary
      const actor = actorOf(exec)

      // The enforcement half of the library's own rules: lock freezes every
      // change, pin blocks delete/archive, and the curator may only touch
      // agent-created skills.
      if (action !== 'show') {
        assertReviewWriteBudget(exec, requested, action)
        await assertMutable(root, requested, action, actor)
      }

      /**
       * Every branch below except `show` mutates the library, so they run inside
       * the writer lane. `patch` is a read-modify-write of a whole file, and the
       * background curator authors the same files from a different agent; without
       * the lane the later write silently wins and both callers are told they
       * succeeded.
       */
      const runAction = async () => {
      switch (action) {
        case 'create': {
          const description = String(args?.description ?? '').trim()
          if (description.length === 0) {
            throw new Error('create requires a description — it is the line the model chooses from in the catalog')
          }
          const directory = skillDirectory(root, requested)
          const file = join(directory, 'SKILL.md')
          try {
            await stat(file)
            throw new Error(
              `a skill named "${requested}" already exists at ${file}; use patch to refine it or rewrite to replace its body`,
            )
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error
          }
          if (cwd !== undefined && scope === 'user') {
            const local = await projectSkillsRoot(cwd)
            if (local !== undefined) {
              try {
                await stat(join(local, requested, 'SKILL.md'))
                ctx.logger?.warn?.(
                  'skill-manage: "%s" also exists under %s and outranks the user copy in this repository',
                  requested,
                  local,
                )
              } catch {
                // no shadowing copy
              }
            }
          }
          const body = String(args?.content ?? '')
          const findings = lintSkill({ description, body })

          // Growth control, not gatekeeping: a second skill answering the first
          // one's question is the expensive kind of clutter — the catalog grows
          // while the model learns two versions that drift apart.
          const catalog = new Map()
          for (const bundle of await listBundles(root)) {
            const summary = await readSummary(root, bundle)
            if (summary.problem === undefined) catalog.set(summary.name, summary)
          }
          if (scope === 'user' && cwd !== undefined) {
            const localRoot = await projectSkillsRoot(cwd)
            if (localRoot !== undefined && localRoot !== root) {
              for (const bundle of await listBundles(localRoot)) {
                const summary = await readSummary(localRoot, bundle)
                if (summary.problem === undefined) catalog.set(summary.name, summary)
              }
            }
          }
          // Built-in and preset skills are part of this session's catalog even
          // though they are not in a writable root; comparing against them is
          // the difference between "new" and "second copy of a bundled skill".
          const readOnly = await readOnlySkills(ctx, cwd)
          const shadowed = readOnly.find((skill) => skill.name === requested)
          if (shadowed !== undefined && !isTrue(args?.confirm_new)) {
            throw new Error(
              `"${requested}" already exists in a read-only layer (built-in/preset): ${shadowed.description}\n\n` +
                'Nothing was written. Reuse that skill, or name this one for the part that is genuinely different.\n' +
                'If you intend to override the bundled skill, call create again with confirm_new: true.',
            )
          }
          const similar = similarSkills({ name: requested, description }, [...catalog.values(), ...readOnly])
          const closest = similar[0]
          const percent = (score) => `${Math.round(score * 100)}%`
          const likelyDuplicate =
            closest !== undefined && (closest.nameScore >= DUPLICATE_NAME || closest.textScore >= DUPLICATE_TEXT)

          // One soft block, not a veto: the model is told what it already has
          // and how to reuse it, then decides. A hard refusal guesses about
          // intent; a silent write guarantees a near-copy.
          if (likelyDuplicate && !isTrue(args?.confirm_new)) {
            const listed = similar
              .map((entry) => `- ${entry.name} (names ${percent(entry.nameScore)} alike, text ${percent(entry.textScore)})`)
              .join('\n')
            throw new Error(
              `"${requested}" looks like something already installed. Nothing was written.\n\n${listed}\n\n` +
                'If it is the same procedure: patch that skill\'s description and body (action patch, or rewrite for the whole body) — that is what keeps the catalog from filling with near-copies.\n' +
                'If it is genuinely a different procedure: call create again with confirm_new: true, and say in the body how it differs.',
            )
          }
          if (closest !== undefined) {
            findings.push(
              `created next to "${closest.name}" (names ${percent(closest.nameScore)} alike, text ${percent(closest.textScore)}) after an explicit confirm_new — they will drift apart unless one of them owns the procedure`,
            )
          }

          const text = await writeNewDoc(
            directory,
            file,
            {
              name: requested,
              description,
              whenToUse: typeof args?.when_to_use === 'string' ? args.when_to_use.trim() : undefined,
              category: typeof args?.category === 'string' ? args.category.trim() : undefined,
              body,
            },
            findings,
          )
          const total = catalog.size + 1
          const pressure =
            total >= CATALOG_BUDGET
              ? `\n\nCatalog is at ${total} skills. Past ${CATALOG_BUDGET} every line of every description rides in each session: delete or merge what stopped earning its place.`
              : ''
          await ledgerOp(() => recordBundleCreate(root, { actor, action: 'create', skill: requested }))
          return `${text}${warning === undefined ? '' : `\n\nNote: ${warning}.`}${pressure}`
        }

        case 'show': {
          const { directory, file, text } = await load(root, requested)
          if (args?.file_path !== undefined) {
            const target = supportingFile(directory, String(args.file_path))
            if (target === undefined) {
              throw new Error('file_path must stay inside the skill directory and must not be SKILL.md')
            }
            const supportText = await readFile(target.path, 'utf8')
            markReviewRead(exec, target.path)
            return `--- ${target.path}\n${supportText}`
          }
          markReviewRead(exec, file)
          const { files, truncated } = await listFilesBelow(directory)
          const listing =
            files.length === 0
              ? 'Supporting files: none (a single SKILL.md).'
              : [
                  `Supporting files (${files.length}${truncated ? '+' : ''}, relative to this bundle):`,
                  ...files.map((entry) => `- ${entry}`),
                  'Read one with action=show, name=<skill>, file_path=<relative path>.',
                ].join('\n')
          return `--- ${file}\n${text}\n\n${listing}`
        }

        case 'patch': {
          const { directory, file, text, parsed } = await load(root, requested)
          assertReviewRead(exec, file, `${requested}/SKILL.md`)
          const oldString = typeof args?.old_string === 'string' ? args.old_string : undefined
          const newString = typeof args?.new_string === 'string' ? args.new_string : ''
          if (oldString === undefined || oldString.length === 0) {
            throw new Error('patch requires old_string; use rewrite to replace the whole body')
          }
          const wantsReview = backgroundEditStaging(actor)
          // Compute against the newest staged proposal for this file, not the
          // live text: the proposal is what will be there once it is approved,
          // and chaining the two keeps both approvable in order.
          const base = wantsReview ? await stagedBaseText(root, file, text) : { text, staged: false }
          const occurrences = base.text.split(oldString).length - 1
          if (occurrences === 0) {
            throw new Error(
              `old_string does not appear in ${file}${base.staged ? ' as the pending change leaves it' : ''}; read the file first — a patch that matches nothing is usually a stale memory of it`,
            )
          }
          if (occurrences > 1 && !isTrue(args?.replace_all)) {
            throw new Error(
              `old_string appears ${occurrences} times in ${file}; include more surrounding text to make it unique, or pass replace_all`,
            )
          }
          // The function form is required, not stylistic: String.replace treats
          // `$&`, `$1`, and `$'` in the replacement as patterns, so a body that
          // legitimately contains `$&` would come back rewritten. Substituting a
          // value verbatim and substituting a pattern are different operations.
          const replaceAll = isTrue(args?.replace_all)
          const next = replaceAll
            ? base.text.split(oldString).join(newString)
            : base.text.replace(oldString, () => newString)
          const reread = parseFrontmatter(next)
          if (reread === undefined) throw new Error('the patch would break the frontmatter; nothing was written')
          if (reread.name === undefined) {
            throw new Error(
              'the patch would remove the `name` field, and a bundle without it is never discovered; nothing was written',
            )
          }
          if (!isSkillName(reread.name)) {
            throw new Error(
              `the patch would set name to ${JSON.stringify(reread.name)}, which is not a valid skill name; nothing was written`,
            )
          }
          if (reread.description === undefined || reread.description.trim().length === 0) {
            throw new Error(
              'the patch would remove the `description` field, and a bundle without it is never discovered; nothing was written',
            )
          }
          // The trigger fields decide whether and when the skill is offered to
          // the model, so a patch that touches them is a redefinition even when
          // it is one line long.
          const triggerChanged =
            reread.name !== parsed.name ||
            reread.description !== parsed.description ||
            (reread.whenToUse ?? '') !== (parsed.whenToUse ?? '')
          const patchEntry = await usageEntry(root, requested)
          const patchTier = wantsReview ? protectionTier(patchEntry, 'patch', { frontmatter: triggerChanged }) : undefined
          if (patchTier !== undefined || base.staged) {
            return queueChange({
              root,
              actor,
              action: 'patch',
              skill: requested,
              file,
              before: base.text,
              after: next,
              patch: { oldString, newString, replaceAll },
              dependsOn: base.dependsOn,
              scope,
              tier: patchTier ?? base.tier ?? 'user-authored',
              reason: `${occurrences > 1 ? `${occurrences} replacements` : '1 replacement'} in SKILL.md`,
            })
          }
          await replaceFile(file, next, { expected: text })
          await ledgerOp(() => recordFileChange(root, { actor, action: 'patch', skill: requested, file }, text, next))
          const findings = lintSkill({
            description: reread.description ?? parsed.description ?? '',
            body: reread.body,
            references: await countFilesBelow(directory),
          })
          const renamed = reread.name === requested
            ? ''
            : `\nNote: the frontmatter name is now "${reread.name}" while the directory is still "${requested}"; the catalog lists the frontmatter name.`
          return [
            `Patched ${file} (${occurrences > 1 ? `${occurrences} replacements` : '1 replacement'}).`,
            ...(findings.length === 0 ? [] : ['', 'Review:', ...findings.map((finding) => `- ${finding}`)]),
            renamed,
          ].join('\n')
        }

        case 'rewrite': {
          const { directory, file, text, parsed } = await load(root, requested)
          assertReviewRead(exec, file, `${requested}/SKILL.md`)
          const description = typeof args?.description === 'string' && args.description.trim().length > 0
            ? args.description.trim()
            : parsed.description
          if (description === undefined || description.length === 0) {
            throw new Error('rewrite needs a description, or an existing skill that already has one')
          }
          const body = String(args?.content ?? '')
          const findings = lintSkill({ description, body, references: await countFilesBelow(directory) })
          const input = {
            name: requested,
            description,
            whenToUse: typeof args?.when_to_use === 'string' ? args.when_to_use.trim() : parsed.whenToUse,
            body,
          }
          const wantsReview = backgroundEditStaging(actor)
          const base = wantsReview ? await stagedBaseText(root, file, text) : { text, staged: false }
          const rendered = rewriteDocument(base.text, { ...input, updated: new Date().toISOString().slice(0, 10) })
          assertReadable(rendered, input)
          const rewriteEntry = await usageEntry(root, requested)
          const rewriteTier = wantsReview ? protectionTier(rewriteEntry, 'rewrite') : undefined
          if (rewriteTier !== undefined || base.staged) {
            return queueChange({
              root,
              actor,
              action: 'rewrite',
              skill: requested,
              file,
              before: base.text,
              after: rendered,
              dependsOn: base.dependsOn,
              scope,
              tier: rewriteTier ?? base.tier ?? 'user-authored',
              reason: `whole body replaced (${body.trim().length} chars)`,
            })
          }
          await replaceFile(file, rendered, { expected: text })
          await ledgerOp(() => recordFileChange(root, { actor, action: 'rewrite', skill: requested, file }, text, rendered))
          return receipt(file, input, findings)
        }

        case 'delete': {
          const directory = await resolveBundle(root, requested)
          assertReviewRead(exec, join(directory, 'SKILL.md'), `${requested}/SKILL.md`)
          // Copy the whole bundle aside before removing it. A support file can be
          // binary, so the ledger keeps a directory copy rather than a text blob;
          // if that copy cannot be made, the delete is refused instead of
          // becoming permanent.
          if (ledgerEnabled) {
            await recordBundleRemoval(root, { actor, action: 'delete', skill: requested, directory })
          }
          await rm(directory, { recursive: true, force: true })
          // A deleted skill must not keep a row in the usage report. Awaited, so
          // a caller that reads `.usage.json` right after this call sees it gone.
          await mutateUsage(root, (usage) => {
            delete usage[requested]
          })
          return `Deleted ${directory}. The catalog refreshes on the next step.`
        }

        case 'write_file': {
          const { directory } = await load(root, requested)
          const target = supportingFile(directory, String(args?.file_path ?? ''))
          if (target === undefined) {
            throw new Error('file_path must stay inside the skill directory and must not be SKILL.md')
          }
          let before = null
          let exists = true
          try {
            await stat(target.path)
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error
            exists = false
          }
          if (exists) {
            assertReviewRead(exec, target.path, `${requested}/${target.relative}`)
            before = await readFile(target.path, 'utf8')
          }
          const content = String(args?.file_content ?? '')
          const wantsReview = backgroundEditStaging(actor)
          const base = wantsReview ? await stagedBaseText(root, target.path, before) : { text: before, staged: false }
          const supportEntry = await usageEntry(root, requested)
          const supportTier = wantsReview ? protectionTier(supportEntry, 'write_file') : undefined
          if (supportTier !== undefined || base.staged) {
            return queueChange({
              root,
              actor,
              action: 'write_file',
              skill: requested,
              file: target.path,
              before: base.text,
              after: content,
              dependsOn: base.dependsOn,
              scope,
              tier: supportTier ?? base.tier ?? 'user-authored',
              reason: `${exists ? 'overwrite' : 'new'} ${target.relative}`,
            })
          }
          await mkdir(dirname(target.path), { recursive: true })
          await replaceFile(target.path, content)
          await ledgerOp(() =>
            recordFileChange(root, { actor, action: 'write_file', skill: requested, file: target.path }, before, content),
          )
          const references = await countFilesBelow(directory)
          const sprawl =
            references > REFERENCES_SPRAWL
              ? `\n\nNote: ${references} supporting files; past ${REFERENCES_SPRAWL} the set stops being a curated package.`
              : ''
          return `Wrote ${target.relative} in ${requested} (${content.length} chars).${sprawl}`
        }

        case 'remove_file': {
          const { directory } = await load(root, requested)
          const target = supportingFile(directory, String(args?.file_path ?? ''))
          if (target === undefined) {
            throw new Error('file_path must stay inside the skill directory and must not be SKILL.md')
          }
          try {
            await stat(target.path)
          } catch {
            throw new Error(`no file ${target.relative} in skill "${requested}"`)
          }
          assertReviewRead(exec, target.path, `${requested}/${target.relative}`)
          const before = await readFile(target.path, 'utf8')
          const wantsReview = backgroundEditStaging(actor)
          const base = wantsReview ? await stagedBaseText(root, target.path, before) : { text: before, staged: false }
          const removeEntry = await usageEntry(root, requested)
          const removeTier = wantsReview ? protectionTier(removeEntry, 'remove_file') : undefined
          if (removeTier !== undefined || base.staged) {
            return queueChange({
              root,
              actor,
              action: 'remove_file',
              skill: requested,
              file: target.path,
              before: base.text,
              after: null,
              dependsOn: base.dependsOn,
              scope,
              tier: removeTier ?? base.tier ?? 'user-authored',
              reason: `remove ${target.relative}`,
            })
          }
          await rm(target.path, { force: true })
          await ledgerOp(() =>
            recordFileChange(root, { actor, action: 'remove_file', skill: requested, file: target.path }, before, null),
          )
          return `Removed ${target.relative} from ${requested}.`
        }

        default:
          throw new Error(`unknown action ${JSON.stringify(action)}; expected one of: ${ACTIONS.join(', ')}`)
      }
      }

      // `show` only reads; holding the lane for it would make a large read block
      // every write behind it.
      return action === 'show' ? runAction() : withWriteLock(runAction)
  }

  ctx.tools.register(tool)
  ctx.logger?.info?.('skill-manage: writing skills under %s', userRoot)
  // Apply the provenance policy once at startup, not only when a tool or the
  // panel is opened: the curator and lifecycle read `.usage.json` without
  // going through `targets`.
  void ensureRoot(userRoot)

  // Usage telemetry. The `skill` tool is the only signal that a skill was
  // actually loaded, and loading leaves no trace in the skill's own directory —
  // which is exactly why the file is needed.
  //
  // Three filters keep the numbers honest, and all three were missing:
  //   - `tools/result` carries the outcome as its second argument; a failed load
  //     is not a use;
  //   - the name must be a real skill name, not whatever the model typed;
  //   - the skill must exist in a root this plugin owns, so bundled skills and
  //     typos never enter the file;
  //   - the row lands in the root that holds it, so a project skill's use count
  //     is not written into the user root and then pruned back out.
  const recordSkillLoad = (exec, result) => {
    if (result?.isError === true) return
    const tool = exec?.name ?? exec?.tool?.name
    if (tool !== 'skill') return
    const args = asJson(exec?.arguments ?? exec?.args ?? exec?.input ?? exec?.call?.arguments)
    const loaded = args?.name
    if (typeof loaded !== 'string' || !isSkillName(loaded)) return
    void (async () => {
      try {
        const headerCwd = exec?.agent?.session?.header?.cwd
        const projectRoot = await projectSkillsRoot(typeof headerCwd === 'string' ? headerCwd : undefined)
        // Project first: when both roots carry the name, discovery picks project.
        for (const root of [projectRoot, userRoot]) {
          if (typeof root !== 'string' || root === '') continue
          if (!(await bundlePresent(root, loaded))) continue
          await mutateUsage(root, (usage, now) => bumpUse(usage, loaded, now))
          // Remember where the load came from: a later edit in this session is
          // friction against that skill, and a session that ends without an
          // edit is a clean use. The root travels with the name because a
          // project skill and a user skill can share a name.
          const sessionId = exec?.agent?.id
          if (typeof sessionId === 'string' && sessionId !== '' && !isPluginSessionId(sessionId)) {
            const loads = sessionLoads.get(sessionId) ?? new Map()
            loads.set(loaded, root)
            sessionLoads.set(sessionId, loads)
          }
          return
        }
      } catch {
        // telemetry never turns a successful load into a failed one
      }
    })()
  }
  try {
    ctx.on('tools/result', (exec, result) => recordSkillLoad(exec, result))
  } catch (error) {
    ctx.logger?.warn?.('skill-manage: usage telemetry unavailable: %s', error?.message ?? error)
  }

  /**
   * Settle the outcome signals when a turn closes.
   *
   * A load used to become a clean use only at `agent/disposed`. On the desktop
   * app that event rarely fires for a conversation the user simply switches away
   * from or closes with the process — so `clean_uses` stayed at zero while loads
   * piled up, and the report could never say a skill was loaded and worked. A
   * completed turn is the smallest honest boundary: the load was used, and the
   * turn closed without editing it. The entry is consumed here, so a later edit
   * cannot be double-counted and a disposed session cannot re-count it.
   *
   * @param agent - the agent whose turn just closed.
   * @returns a promise for the telemetry writes, so a test can await them.
   */
  const settleCleanUses = (agent) => {
    const id = agent?.id
    if (typeof id !== 'string' || id === '') return undefined
    const loads = sessionLoads.get(id)
    if (loads === undefined || loads.size === 0) return undefined
    // Taken out of the map before the first await: turn-stopping and the idle
    // fallback can fire for the same boundary, and both must not settle it.
    sessionLoads.delete(id)
    const writes = []
    for (const [name, root] of loads) {
      writes.push(
        mutateUsage(root, (usage, now) => bumpCleanUse(usage, name, now)).catch((error) => {
          ctx.logger?.warn?.('skill-manage: clean-use telemetry failed for %s: %s', name, error?.message ?? error)
        }),
      )
    }
    return Promise.all(writes)
  }

  try {
    ctx.on('agent/turn-stopping', (payload) => settleCleanUses(payload?.agent))
  } catch (error) {
    ctx.logger?.warn?.('skill-manage: clean-use settlement unavailable: %s', error?.message ?? error)
  }

  try {
    ctx.on('agent/status', (payload) => {
      if (payload?.status === 'idle') return settleCleanUses(payload?.agent)
    })
  } catch {
    // without status events the turn-stopping hook still settles the count
  }

  // The creation nudge's counter. A tool call is the unit hermes counts
  // (`skills.creation_nudge_interval`), and a `skill_manage` call resets it:
  // the model just saved something, so there is nothing to review yet.
  const countToolIteration = (exec) => {
    if (!reviewEnabled) return
    const id = exec?.agent?.id
    if (typeof id !== 'string' || id === '' || isPluginSessionId(id)) return
    const tool = exec?.name ?? exec?.tool?.name
    if (tool === 'skill_manage') {
      reviewCounters.set(id, 0)
      return
    }
    reviewCounters.set(id, (reviewCounters.get(id) ?? 0) + 1)
  }

  try {
    ctx.on('tools/result', (exec) => countToolIteration(exec))
  } catch (error) {
    ctx.logger?.warn?.('skill-manage: creation nudge counter unavailable: %s', error?.message ?? error)
  }

  try {
    ctx.on('agent/disposed', (payload) => {
      const id = payload?.agent?.id
      if (typeof id !== 'string') return
      // Fallback for a session that closed mid-turn, before any turn boundary:
      // whatever it loaded is still a clean use. A session that already settled
      // at a turn end has an empty map, so this cannot count it twice.
      void settleCleanUses(payload?.agent)
      sessionLoads.delete(id)
      reviewCounters.delete(id)
      reviewReads.delete(id)
      reviewWrites.delete(id)
      reviewsRunning.delete(id)
      reviewLastRun.delete(id)
    })
  } catch {
    // A registry without disposal events still works: the maps are process-local.
  }

  // The turn-closing hook: the same moment hermes' `finalize_turn` evaluates
  // `skill_review_due()`. Firing here keeps the review out of the live turn and
  // out of the user's next message — the fork replays a snapshot instead.
  // `agent/status` idle is the fallback for a composition that does not deliver
  // turn-stopping to a root-scoped plugin: the agent still goes idle once the
  // turn is over, and the counter is checked at the same boundary.
  const maybeStartReview = (agent) => {
    if (!reviewEnabled) return
    const id = agent?.id
    if (typeof id !== 'string' || id === '') return
    if (reviewsRunning.has(id)) return
    if (
      !shouldStartReview({
        enabled: reviewEnabled,
        interval: reviewInterval,
        iters: reviewCounters.get(id) ?? 0,
        sessionId: id,
      })
    ) {
      return
    }

    // A cooldown, not a schedule: the counter stays full while the cooldown
    // runs, so the pass starts on the first turn boundary after it expires. This
    // is what stops a long session from re-reviewing the same conversation three
    // to five times and growing one skill by a section each round.
    const lastReview = reviewLastRun.get(id) ?? 0
    if (reviewCooldownMs > 0 && Date.now() - lastReview < reviewCooldownMs) return

    // Only a top-level session is a learning surface: subagent work and the
    // forks this plugin spawns must not trigger a review of their own work.
    // Without a roots registry the pass is allowed; the id-prefix check above
    // already excludes the forks.
    let roots
    try {
      roots = ctx.get('agents')?.roots?.()
    } catch {
      roots = undefined
    }
    if (Array.isArray(roots) && roots.length > 0 && !roots.some((entry) => entry?.id === id)) return

    // The child has to live in the parent's workspace: cwd feeds the session
    // header and the prompt's working-directory statement, and a different cwd
    // means a different request prefix (plus a fork that lands in another
    // workspace folder). process.cwd() is the host process, not the session.
    let parentCwd = process.cwd()
    try {
      const headerCwd = agent?.session?.header?.cwd
      if (typeof headerCwd === 'string' && headerCwd !== '') parentCwd = headerCwd
    } catch {
      // keep the process cwd when the header is unreadable
    }

    reviewCounters.set(id, 0)
    reviewsRunning.add(id)
    void (async () => {
      // Cost fuse: a background pass must not spend an unbounded share of the
      // day's quota. Checked before construction so an exhausted budget starts
      // no agent at all; the spend is recorded when the pass settles.
      const budget = await budgetStatus(userRoot, { limit: dailyTokenBudget })
      if (!budget.ok) {
        ctx.logger?.warn?.(
          'skill-manage: session review skipped: daily token budget exhausted (%d/%d)',
          budget.used,
          budget.limit,
        )
        reviewsRunning.delete(id)
        // Do not retry on every turn boundary for the rest of the session; the
        // budget resets at the next UTC day, not at the next turn.
        reviewLastRun.set(id, Date.now())
        return
      }
      // The project root is what lets a repo-specific lesson go to
      // `.dsh/skills` instead of polluting the cross-project library.
      const projectRoot = await projectSkillsRoot(parentCwd)
      return runSessionReview(ctx, {
        root: userRoot,
        cwd: parentCwd,
        home,
        parentSessionId: id,
        projectRoot,
        dryRun: reviewDryRun,
        waitMs: reviewWaitMs,
        seedEnabled: reviewSeedEnabled,
        inputMode: reviewInput,
        seedMaxEvents: reviewSeedMaxEvents,
        seedMaxInputTokens: reviewSeedMaxInputTokens,
        seedAttempts: reviewSeedAttempts,
        seedRetryDelayMs: reviewSeedRetryDelayMs,
        degradeEnabled: reviewDegrade,
        degradeMaxMessages: reviewDegradeMaxMessages,
        distillMaxChars: reviewDistillMaxChars,
        distillAboveTokens: reviewDistillAboveTokens,
        auxModel: reviewRoute,
        dailyTokenBudget,
        // The live parent agent: its composition is what a seeded fork mirrors.
        // Its tool face is NOT mirrored — the reviewer only ever gets
        // skill_manage (see review.js).
        parentAgent: agent,
        // The pass may outlive this call; its watcher owns the final delivery, so
        // the read/write bookkeeping — and the "a review is running" flag — has to
        // be cleared from there. Clearing it when `runSessionReview` returns would
        // release the flag while the watcher was still working, letting a second
        // pass overlap when the cooldown is short.
        onChildSettled: (childId) => {
          reviewReads.delete(childId)
          reviewWrites.delete(childId)
          reviewsRunning.delete(id)
          reviewLastRun.set(id, Date.now())
        },
      })
    })()
      .then((receipt) => {
        // No child ever ran (seed disabled, empty log, construction failure):
        // release the flag without spending the cooldown.
        if (receipt?.started !== true) reviewsRunning.delete(id)
        // One line answers the cost question: which input shape, how big, and
        // what the provider charged with its cache split.
        ctx.logger?.info?.(
          'skill-manage: session review mode=%s input=%s measured=%d events=%d distilled=%d usage=%j',
          receipt?.mode ?? 'none',
          receipt?.inputMode ?? 'none',
          receipt?.measuredTokens ?? 0,
          receipt?.seededEvents ?? 0,
          receipt?.distilledChars ?? 0,
          receipt?.usage ?? null,
        )
      })
      .catch((error) => {
        ctx.logger?.warn?.('skill-manage: session review failed: %s', error?.stack ?? error?.message ?? error)
        reviewsRunning.delete(id)
      })
  }

  try {
    ctx.on('agent/turn-stopping', (payload) => maybeStartReview(payload?.agent))
  } catch (error) {
    ctx.logger?.warn?.('skill-manage: turn-stopping review trigger unavailable: %s', error?.message ?? error)
  }

  try {
    ctx.on('agent/status', (payload) => {
      if (payload?.status === 'idle') maybeStartReview(payload?.agent)
    })
  } catch (error) {
    ctx.logger?.warn?.('skill-manage: idle review fallback unavailable: %s', error?.message ?? error)
  }

  // Prove the seeded fork mounts, once per process.
  //
  // A review can now legitimately run as a degraded transcript, so a broken seed
  // no longer shows up as "no report" — it shows up as every pass silently taking
  // the slow path. This probe replays the same construction the review would, with
  // no model call, and records the outcome where it can be read.
  // Opt-in: it scans the newest session, mounts a seeded fork and removes it
  // again. Useful when debugging the seed path, surprising on a normal install.
  if (reviewSeedEnabled && config?.seedSelfTest === true) {
    const probeTimer = setTimeout(() => {
      void runSeedSelfTest(ctx, { home, root: userRoot, cwd: process.cwd() }).catch(() => {})
    }, 20_000)
    probeTimer.unref?.()
  }

  if (guidance) {
    ctx.systemPrompt.context({
      name: 'skill-manage:guidance',
      order: 92,
      text: () => [
        '<skill_self_management>',
        'You can create and update reusable skills with the `skill_manage` tool.',
        'Save one when: you worked out a multi-step procedure worth repeating; you hit errors or dead ends and then found the working path; or the user corrected your approach.',
        'Global tone, language, verbosity, and format preferences are not skills: they apply across every task and belong in the persona or global rules. A skill only helps when it is loaded.',
        'Write the rule and its reason, not the story: no dates, PR numbers, commit hashes, session ids, or absolute paths.',
        'Patch an existing skill instead of creating a near-duplicate: a create that looks like an installed skill returns that match and writes nothing — reuse it, or pass confirm_new: true if it is genuinely different.',
        '</skill_self_management>',
      ].join('\n'),
    })
  }

  // The panel's data route. Optional: a composition without a Web server (a CLI
  // session) simply has no panel to answer, and the tool must still activate.
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => disposeScopeHandles())
  }

  /**
   * Mount the route on whichever context owns the Web server.
   *
   * `webServer` is not necessarily present when this row applies: at a cold boot
   * the Web runtime can activate after the profile bundles, and a one-shot
   * `ctx.get('webServer')` then quietly mounts nothing — the panel reports a
   * read failure while the tool itself looks healthy. `ctx.inject` runs the
   * callback when the service appears (immediately when it is already there),
   * which covers both the boot order and a hot reload.
   */
  /**
   * Read a small JSON request body.
   * @param req - the HTTP request.
   * @returns the parsed object.
   */
  const readJsonBody = (req) =>
    new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 256_000) {
          reject(new Error('request body is too large'))
          req.destroy?.()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          resolve(parsed !== null && typeof parsed === 'object' ? parsed : {})
        } catch {
          reject(new Error('request body is not valid JSON'))
        }
      })
      req.on('error', reject)
    })

  /**
   * The panel's mutating route is same-origin only.
   *
   * `x-skill-manage` is a custom header: a cross-site form cannot send it, and a
   * cross-site fetch would need a CORS preflight this server never approves.
   * That is the practical CSRF boundary for a localhost GUI.
   */
  function assertPanelRequest(req) {
    const method = String(req?.method ?? 'GET').toUpperCase()
    if (method !== 'POST') throw Object.assign(new Error('method not allowed'), { status: 405 })
    if (String(req?.headers?.['x-skill-manage'] ?? '') !== '1') {
      throw Object.assign(new Error('missing x-skill-manage header'), { status: 403 })
    }
    const site = String(req?.headers?.['sec-fetch-site'] ?? '')
    if (site !== '' && site !== 'same-origin' && site !== 'none') {
      throw Object.assign(new Error('cross-site request refused'), { status: 403 })
    }
    const origin = String(req?.headers?.origin ?? '')
    if (origin !== '') {
      const host = String(req?.headers?.host ?? '')
      const match = /^https?:\/\/(.+)$/u.exec(origin)
      if (match === null || match[1] !== host) {
        throw Object.assign(new Error('origin does not match this host'), { status: 403 })
      }
    }
    const type = String(req?.headers?.['content-type'] ?? '')
    if (!type.includes('application/json')) {
      throw Object.assign(new Error('content-type must be application/json'), { status: 415 })
    }
  }

  /** Resolve the root a panel action names; a client-supplied cwd is only a hint. */
  async function panelRoot(scope, cwd) {
    if (scope === 'project') {
      const root = await projectSkillsRoot(typeof cwd === 'string' && cwd !== '' ? cwd : undefined)
      if (root === undefined) throw new Error('no project root was resolved for this workspace')
      return root
    }
    return userRoot
  }

  /** Roots that may hold a pending id, most specific first. */
  async function pendingRoots(cwd) {
    const projectRoot = await projectSkillsRoot(typeof cwd === 'string' && cwd !== '' ? cwd : undefined)
    return [projectRoot, userRoot].filter((root, index, list) => typeof root === 'string' && root !== '' && list.indexOf(root) === index)
  }

  /**
   * One mutation requested by the Web panel. Every branch is the same operation
   * the tool exposes, with the same guards; this is a second transport, not a
   * second policy.
   */
  async function panelAction(payload) {
    const action = String(payload?.action ?? '').trim().toLowerCase()
    const name = typeof payload?.name === 'string' ? payload.name.trim() : ''
    const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
    const cwd = typeof payload?.cwd === 'string' ? payload.cwd : undefined

    if (action === 'approve' || action === 'reject') {
      if (id === '') throw new Error(`${action} requires a pending id`)
      let found
      for (const root of await pendingRoots(cwd)) {
        const records = await listPending(root)
        const record = records.find((entry) => entry.id === id) ?? records.find((entry) => entry.id.startsWith(id))
        if (record !== undefined) {
          found = { record, root }
          break
        }
      }
      if (found === undefined) throw new Error(`no pending change matches ${JSON.stringify(id)}`)
      if (action === 'approve') {
        const applied = await withWriteLock(() => applyPending(found.root, found.record.id, { approvedBy: 'panel' }))
        return `Approved ${applied.record.id}: applied ${applied.record.action} to ${applied.record.skill}. The catalog refreshes on the next step.`
      }
      const rejected = await rejectPending(found.root, found.record.id)
      return `Rejected ${rejected.id}; ${rejected.skill} is unchanged.`
    }

    if (action === 'undo') {
      if (id === '') throw new Error('undo requires a ledger entry id')
      // The same entry can live in either root; search both like `rollback`.
      let matched
      for (const root of await pendingRoots(cwd)) {
        const entry = await findLedgerEntry(root, id)
        if (entry !== undefined) {
          matched = { root, entry }
          break
        }
      }
      if (matched === undefined) throw new Error(`no ledger entry matches ${JSON.stringify(id)}`)
      const reverted = await withWriteLock(() => revertLedgerEntry(matched.root, matched.entry.id))
      await reconcile(matched.root)
      return `Undid ${reverted.entry.id} (${reverted.entry.action} ${reverted.entry.skill ?? ''}): ${reverted.description}.`
    }

    if (action === 'restore') {
      if (!isSkillName(name)) throw new Error('restore requires a valid skill name')
      const roots = await pendingRoots(cwd)
      let found
      for (const root of roots) {
        const bundle = await findArchived(root, name)
        if (bundle !== undefined) {
          found = { root, bundle }
          break
        }
      }
      if (found === undefined) throw new Error(`"${name}" is not in any .archive under ${roots.join(' or ')}`)
      // The usage row is keyed by the catalog name, which can differ from the
      // archived directory name; the archived row is what carries `archived_at`.
      let catalogName = name
      try {
        const parsed = parseFrontmatter(await readFile(join(found.root, '.archive', found.bundle, 'SKILL.md'), 'utf8'))
        if (typeof parsed?.name === 'string' && parsed.name !== '') catalogName = parsed.name
      } catch {
        // fall back to the bundle name
      }
      await withWriteLock(async () => {
        const previous = (await readUsage(found.root))[catalogName]?.archived_at ?? null
        await restoreArchivedSkill(found.root, found.bundle)
        await mutateUsage(found.root, (usage) => {
          const entry = usage[catalogName]
          if (entry !== undefined) delete entry.archived_at
        })
        await ledgerOp(() =>
          recordBundleMove(found.root, {
            actor: 'human',
            action: 'restore',
            skill: catalogName,
            from: `.archive/${found.bundle}`,
            to: found.bundle,
            state: {
              before: { archived_at: previous ?? new Date().toISOString() },
              after: { archived_at: null },
            },
          }),
        )
      })
      await reconcile(found.root)
      return `Restored "${catalogName}" from .archive into ${found.root}. The catalog refreshes on the next step.`
    }

    // Read-only: the panel's "what is actually in this skill" drawer. `show`
    // exists as a tool action; this is the same read, without a chat turn.
    if (action === 'preview') {
      if (payload?.kind === 'report') {
        const reportName = typeof payload?.report === 'string' ? payload.report.trim() : ''
        if (!/^session-review-.+\.md$/u.test(reportName)) throw new Error('unknown report name')
        const target = join(userRoot, '.curator', reportName)
        const text = await readFile(target, 'utf8')
        return { message: `Report ${reportName}`, text, path: target }
      }
      if (!isSkillName(name)) throw new Error('preview requires a valid skill name')
      let holder
      for (const root of await pendingRoots(cwd)) {
        if (await bundlePresent(root, name)) {
          holder = root
          break
        }
      }
      if (holder === undefined) throw new Error(`no live skill named "${name}"`)
      const { directory, file, text } = await load(holder, name)
      const { files, truncated } = await listFilesBelow(directory)
      return {
        message: `Preview of ${name}`,
        text,
        path: file,
        root: holder,
        files,
        truncated,
      }
    }

    // The deterministic lifecycle pass, on demand. The panel defaults to report
    // only: a web button should not silently archive a skill the user did not
    // read the candidates for.
    if (action === 'maintain') {
      const scope = payload?.scope === 'project' ? 'project' : 'user'
      const root = await panelRoot(scope, cwd)
      const dryRun = payload?.dry_run !== false
      const result = await maintainLibrary(root, { dryRun, actor: 'human' })
      return [
        `Lifecycle pass over ${root}${dryRun ? ' (report only, nothing moved)' : ''}.`,
        '',
        ...result.lines,
      ].join('\n')
    }

    // A one-click review pass, always as a preview: it forks a background agent,
    // so it returns a receipt immediately and the report lands in `.curator/`
    // for the panel to show. Editing from a button would be a different promise
    // than the tool's `curate`, which asks first.
    if (action === 'curate') {
      const scope = payload?.scope === 'project' ? 'project' : 'user'
      const root = await panelRoot(scope, cwd)
      const budget = await budgetStatus(root, { limit: dailyTokenBudget })
      if (!budget.ok) {
        throw new Error(
          `daily token budget exhausted (${budget.used}/${budget.limit}); the panel pass runs again after the UTC day resets`,
        )
      }
      const projectRoot = await projectSkillsRoot(typeof cwd === 'string' && cwd !== '' ? cwd : undefined)
      const receipt = await runCurator(ctx, {
        root,
        cwd: typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd(),
        home,
        findings: await findingsFor(root),
        projectRoot,
        readOnly: true,
        waitMs: 0,
        backupKeep,
        agentOptions: curatorRoute,
        dailyTokenBudget,
      })
      return [
        `Curator preview ${receipt.finished ? 'finished' : 'started'} (${root}).`,
        `Report: ${receipt.reportPath}`,
        receipt.report.trim() === ''
          ? 'No report yet — the pass is still working. Refresh the panel in a minute.'
          : `\n${receipt.report.trim()}`,
      ].join('\n')
    }

    if (name === '' || !isSkillName(name)) throw new Error('a valid skill name is required')
    if (!['pin', 'unpin', 'lock', 'unlock', 'adopt', 'unadopt', 'archive'].includes(action)) {
      throw new Error(`unknown panel action ${JSON.stringify(action)}`)
    }
    const scope = payload?.scope === 'project' ? 'project' : 'user'
    const root = await panelRoot(scope, cwd)

    if (!(await bundlePresent(root, name))) throw new Error(`no live skill named "${name}" in ${root}`)
    if (action === 'archive') {
      const entry = await usageEntry(root, name)
      if (entry.locked === true) throw new Error(`skill "${name}" is locked`)
      if (entry.pinned === true) throw new Error(`skill "${name}" is pinned; unpin it before archiving`)
      const bundle = basename(await resolveBundle(root, name))
      await withWriteLock(async () => {
        await archiveSkill(root, bundle)
        let archivedAt
        await mutateUsage(root, (usage, now) => {
          const record = usage[name] ?? (usage[name] = {})
          archivedAt = new Date(now).toISOString()
          record.archived_at = archivedAt
        })
        await ledgerOp(() =>
          recordBundleMove(root, {
            actor: 'human',
            action: 'archive',
            skill: name,
            from: bundle,
            to: `.archive/${bundle}`,
            state: { before: { archived_at: null }, after: { archived_at: archivedAt ?? null } },
          }),
        )
      })
      return `Archived "${name}". The catalog refreshes on the next step.`
    }
    return applyStateAction(root, name, action, 'human')
  }

  /** Answer one panel command; every failure is a JSON body, never a dead socket. */
  const serveAction = async (req, res) => {
    const send = (status, body) => {
      const text = JSON.stringify(body)
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        'cache-control': 'no-store',
      })
      res.end(text)
    }
    try {
      assertPanelRequest(req)
      const payload = await readJsonBody(req)
      const result = await panelAction(payload)
      // Most actions answer with one line; `preview` answers with the document
      // itself, which the drawer renders. Both keep `ok` first for the client.
      send(200, typeof result === 'string' ? { ok: true, message: result } : { ok: true, ...result })
    } catch (error) {
      send(Number.isFinite(error?.status) ? error.status : 400, {
        ok: false,
        error: String(error?.message ?? error),
      })
    }
  }

  const installCatalogRoute = (host) => {
    // The callback may or may not receive a scoped context; both shapes end at
    // the same service, so resolve it instead of trusting the argument.
    const target = host !== undefined && typeof host?.effect === 'function' ? host : ctx
    const server = target.webServer ?? target.get?.('webServer')
    if (server === undefined) {
      ctx.logger?.warn?.('skill-manage: no webServer, Skill Manager panel data cannot be served')
      return
    }
    try {
      target.effect(() =>
        server.register({
          kind: 'exact',
          path: CATALOG_PATH,
          handler: (req, res) =>
            serveCatalog(ctx, req, res, {
              userRoot,
              staleDays: staleAfterDays,
              archiveDays: archiveAfterDays,
              dailyTokenBudget,
              staging: reviewStaging,
              stageUseCount: reviewStageUseCount,
              autoManageSkills,
              userOwnedSkills: [...userOwnedSkills],
            }),
        }),
      )
      // The panel's own settings surface. DSH only exposes schema forms for
      // volatile fields, and none of these are live-reloadable, so the panel
      // reads the row's effective config and writes through the config editor.
      // A save restarts this plugin, which is exactly what applying the values
      // needs.
      target.effect(() =>
        server.register({
          kind: 'exact',
          path: CONFIG_PATH,
          handler: async (req, res) => {
            const sendJson = (status, body) => {
              res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
              res.end(JSON.stringify(body))
            }
            try {
              const entry = ctx.fiber?.entry
              if (entry === undefined) throw new Error('plugin row is not available')
              if (String(req?.method ?? 'GET').toUpperCase() === 'GET') {
                const schema = ctx.fiber?.runtime?.Config
                const keys = Object.keys(schema?.dict ?? {})
                const defaults = entry.options?.config ?? {}
                const effective = entry.fiber?.effectiveConfig ?? defaults
                const value = {}
                for (const key of keys) value[key] = effective?.[key] ?? defaults?.[key]
                // The settings form shows today's spend beside the budget
                // field, so the number that governs it comes from the same
                // read rather than a second round trip to the catalog.
                const budget = await budgetStatus(userRoot, { limit: dailyTokenBudget }).catch(() => null)
                sendJson(200, {
                  ok: true,
                  value,
                  budget:
                    budget === null
                      ? null
                      : { used: budget.used, limit: budget.limit, passes: budget.passes, day: budget.day },
                })
                return
              }
              assertPanelRequest(req)
              const body = await readJsonBody(req)
              const patch = body?.patch
              if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
                throw Object.assign(new Error('patch must be an object'), { status: 400 })
              }
              const schema = ctx.fiber?.runtime?.Config
              const allowed = new Set(Object.keys(schema?.dict ?? {}))
              for (const key of Object.keys(patch)) {
                if (!allowed.has(key)) throw Object.assign(new Error(`unknown config key ${key}`), { status: 400 })
              }
              const editor = ctx.get('configEditor', false)
              if (editor === undefined) throw new Error('configuration cannot be saved in this profile')
              await editor.edit(entry, (current) => ({ ...current, ...patch }))
              sendJson(200, { ok: true, reloading: true })
            } catch (error) {
              sendJson(Number.isFinite(error?.status) ? error.status : 400, {
                ok: false,
                error: String(error?.message ?? error),
              })
            }
          },
        }),
      )
      target.effect(() =>
        server.register({
          kind: 'exact',
          path: ACTION_PATH,
          handler: (req, res) => serveAction(req, res),
        }),
      )
      ctx.logger?.info?.('skill-manage: Skill Manager panel data served at %s', CATALOG_PATH)
    } catch (error) {
      ctx.logger?.warn?.('skill-manage: catalog route not registered: %s', error?.message ?? error)
    }
  }

  let deferred = false
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (host) => installCatalogRoute(host))
      deferred = true
    } catch (error) {
      ctx.logger?.warn?.('skill-manage: webServer injection unavailable: %s', error?.message ?? error)
    }
  }
  if (!deferred && ctx.get('webServer') !== undefined) installCatalogRoute(ctx)

  // The idle schedule. Off only when the caller says so; a pass is expensive
  // (a forked agent and a model turn) but it is also the only thing that keeps
  // the library from silently rotting.
  if (config?.curatorEnabled !== false) {
    const hours = Number(config?.curatorIntervalHours ?? 168)
    const idle = Number(config?.curatorMinIdleMinutes ?? 120)
    void (async () => {
      // The desktop host starts in its own install directory, not the user's
      // workspace: `process.cwd()` made the schedule blind to any project root,
      // so a repo-specific lesson could never be routed to `.dsh/skills`.
      let workspace = process.cwd()
      try {
        const directory = ctx.get('workingDirectory')?.defaultDirectory
        if (typeof directory === 'string' && directory.length > 0) workspace = directory
      } catch {
        // no working-directory service: the process directory stays the view root
      }
      const projectRoot = await projectSkillsRoot(workspace)
      return startCuratorSchedule(ctx, {
        root: userRoot,
        cwd: workspace,
        home,
        projectRoot,
        intervalHours: Number.isFinite(hours) && hours > 0 ? hours : 168,
        minIdleMinutes: Number.isFinite(idle) && idle >= 0 ? idle : 120,
        // Phase 2 (LLM merge/rewrite) is opt-in: a schedule that silently edits the
        // library while the user is away is how a curator loses trust.
        dryRun: config?.curatorDryRun !== false,
        backupKeep,
        ignoreActivity: config?.curatorIgnoreActivity === true,
        findingsFor: () => findingsFor(userRoot),
        // Phase 1 runs on its own cadence and spends no tokens.
        lifecycleHours,
        maintain: curatorLifecycle
          ? () => maintainLibrary(userRoot, { actor: 'curator' })
          : undefined,
        agentOptions: curatorRoute,
        dailyTokenBudget,
      })
    })().catch((error) => {
      ctx.logger?.warn?.('skill-manage: curator schedule unavailable: %s', error?.message ?? error)
    })
  }
}
