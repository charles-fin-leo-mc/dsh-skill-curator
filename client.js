/**
 * Skill Manager — the Web half.
 *
 * Three registrations, all root-scoped:
 *
 *   - `sidebar.panellist` supplies only the rail icon; the shell owns the
 *     button and resolves its label from the list metadata we register.
 *   - `main` supplies the page under the key that matches that list id.
 *   - `plugins.bundle.config` supplies the settings section on this bundle's
 *     page in the Plugin Manager, which is where DSH users look for them.
 *
 * The catalog itself is read from the Host half's read-only HTTP route. A
 * third-party package cannot declare a Remote namespace, so a plain same-origin
 * GET against a route the Host registers is the one channel both halves own.
 */

window.__ModuleLoader__.load({
  // Must be the package name: the shell keys client modules by it. The panel's
  // own slot id (PANEL_ID) stays 'skill-manage' and is unrelated.
  id: 'dsh-skill-curator',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const ENDPOINT = '/skill-manage/catalog'
    const ACTION_ENDPOINT = '/skill-manage/action'
    const PANEL_ID = 'skill-manage'
    // The panel's own settings route; DSH only renders forms for volatile rows.
    const CONFIG_ENDPOINT = '/skill-manage/config'

    /** Chinese when the shell says so, English otherwise. */
    const TEXT = {
      zh: {
        title: '技能',
        subtitle: '当前生效的技能目录',
        search: '搜索技能名或描述…',
        refresh: '刷新',
        loading: '正在读取技能目录…',
        empty: '没有匹配的技能',
        retry: '重试',
        failed: '读取技能目录失败',
        count: (n) => `${n} 个技能`,
        truncated: '发现尚未完成',
        host: '宿主',
        sourceLabels: {
          'user-dsh': '用户',
          'user-agents': '用户',
          'project-dsh': '项目',
          'project-agents': '项目',
          runtime: '运行时',
          bundled: '内置',
          custom: '自定义',
        },
        sourceOther: '其他',
        noDescription: '（无描述）',
        pinned: '置顶',
        locked: '锁定',
        stale: '闲置',
        loads: (n) => `加载 ${n} 次`,
        patches: (n) => `修补 ${n} 次`,
        lastUsed: '最近使用',
        pendingTitle: '待审变更',
        pendingEmpty: '没有待审的后台改动',
        approve: '批准',
        reject: '驳回',
        pin: '置顶',
        unpin: '取消置顶',
        lock: '锁定',
        unlock: '解锁',
        adopt: '纳管',
        unadopt: '取消纳管',
        adopted: '已纳管',
        agentOwned: 'Agent 创建',
        userOwned: '用户',
        readOnly: '只读',
        archive: '归档',
        undo: '撤销',
        reverted: '已撤销',
        recentTitle: '最近变更',
        noRecent: '还没有账本记录',
        budget: '今日后台用量',
        clean: (n) => `干净加载 ${n}`,
        friction: (n) => `摩擦 ${n}`,
        tierUser: '用户手写',
        tierFrontmatter: '改触发词',
        tierStructural: '整篇/删文件',
        pendingAfter: (id) => `依赖 ${id}`,
        pendingAfterGone: (id) => `前置 ${id} 已不在`,
        confirmArchive: (name) => `确定把「${name}」移入 .archive？可以 restore 回来。`,
        actionFailed: '操作失败',
        actionDone: '已完成',
        pendingBadge: (n) => `待审 ${n}`,
        queued: '后台改动已排队，等你批准',
        actions: '操作',
        preview: '预览',
        hidePreview: '收起',
        previewFailed: '正文读取失败',
        files: '附属文件',
        noFiles: '只有 SKILL.md',
        archivedTitle: '已归档（不在目录里）',
        restore: '恢复',
        confirmRestore: (name) => `把「${name}」从 .archive 恢复回技能目录？`,
        maintain: '巡检',
        curate: '复盘',
        confirmCurate: '在后台起一次只读复盘（会调用模型并消耗 token）？',
        churn: (patches, uses) => `${patches} 补 / ${uses} 用`,
        recentReview: '最近一次审查',
        noReport: '还没有会话审查报告',
        reportTruncated: '（报告较长，只显示开头）',
        curatorLast: '上次巡检',
        running: '进行中…',
        settings: '设置',
        backToSkills: '返回技能',
        settingsIntro: '这些配置存在当前 profile 里。面板与插件管理器两处是同一份数据，不是两份；一处保存后另一处刷新即见。',
        settingsHeaderSub: '审查、纳管与 curator 的行为都在这里',
        settingsJumpTitle: '跳到本插件的设置表单',
        settingsUnavailable: '当前 profile 没有暴露这个插件的配置表单。',
        settingsLoading: '正在读取配置…',
        settingsNoChange: '没有改动',
        settingsStale: '另一处已改过，已载入最新值。',
        settingsReadOnly: '当前 profile 的配置是只读的。',
        settingsTokenNote: '审查与 curator 都会在后台起 agent、消耗 token。auxModel 留空时跟随当前会话模型。',
        settingsFailed: '保存失败',
        settingsSave: '保存',
        settingsSaving: '保存中…',
        settingsSaved: '已保存，插件正在重载',
        settingsRestartNote: '保存后插件会自动重载，技能面板会短暂刷新。',
        fieldGuidance: '注入技能写作引导',
        fieldReviewEnabled: '启用会话审查',
        fieldReviewDryRun: '只出报告，不改技能',
        fieldCreationNudgeInterval: '每 N 次工具调用审查一次（0 = 关闭自动触发）',
        fieldAuxProvider: '后台模型 provider（留空 = 跟随会话）',
        fieldAuxModel: '后台模型名（留空 = 跟随会话，可能很贵）',
        fieldDailyTokenBudget: '每日 token 上限（0 = 不限）',
        fieldReviewStaging: '用户/高频技能的改动先进待审',
        fieldAutoManageSkills: '自动纳管无来源记录的既有技能',
        fieldUserOwnedSkills: '永不自动纳管的技能（逗号分隔）',
        fieldCuratorEnabled: '启用空闲期 curator',
        fieldCuratorDryRun: 'curator 只出报告',
        fieldCuratorIntervalHours: '两次 curator 复盘间隔（小时）',
        fieldCuratorMinIdleMinutes: 'curator 前需要空闲的分钟数',
      },
      en: {
        title: 'Skills',
        subtitle: 'Skills in effect right now',
        search: 'Search by name or description…',
        refresh: 'Refresh',
        loading: 'Reading the skill catalog…',
        empty: 'No matching skill',
        retry: 'Retry',
        failed: 'Could not read the skill catalog',
        count: (n) => `${n} skill${n === 1 ? '' : 's'}`,
        truncated: 'discovery has not finished',
        host: 'Host',
        sourceLabels: {
          'user-dsh': 'user',
          'user-agents': 'user',
          'project-dsh': 'project',
          'project-agents': 'project',
          runtime: 'runtime',
          bundled: 'bundled',
          custom: 'custom',
        },
        sourceOther: 'other',
        noDescription: '(no description)',
        pinned: 'pinned',
        locked: 'locked',
        stale: 'stale',
        loads: (n) => `${n} load${n === 1 ? '' : 's'}`,
        patches: (n) => `${n} patch${n === 1 ? '' : 'es'}`,
        lastUsed: 'last used',
        pendingTitle: 'Pending review',
        pendingEmpty: 'No staged background changes',
        approve: 'Approve',
        reject: 'Reject',
        pin: 'Pin',
        unpin: 'Unpin',
        lock: 'Lock',
        unlock: 'Unlock',
        adopt: 'Adopt',
        unadopt: 'Unadopt',
        adopted: 'adopted',
        agentOwned: 'agent-created',
        userOwned: 'user',
        readOnly: 'read-only',
        archive: 'Archive',
        undo: 'Undo',
        reverted: 'reverted',
        recentTitle: 'Recent changes',
        noRecent: 'No ledger entries yet',
        budget: 'Background tokens today',
        clean: (n) => `${n} clean`,
        friction: (n) => `${n} friction`,
        tierUser: 'user-authored',
        tierFrontmatter: 'trigger fields',
        tierStructural: 'whole body / file',
        pendingAfter: (id) => `after ${id}`,
        pendingAfterGone: (id) => `base ${id} is gone`,
        confirmArchive: (name) => `Move "${name}" into .archive? It can be restored.`,
        actionFailed: 'Action failed',
        actionDone: 'Done',
        pendingBadge: (n) => `${n} pending`,
        queued: 'Background change queued for your approval',
        actions: 'Actions',
        preview: 'Preview',
        hidePreview: 'Hide',
        previewFailed: 'Could not read the body',
        files: 'Supporting files',
        noFiles: 'SKILL.md only',
        archivedTitle: 'Archived (out of the catalog)',
        restore: 'Restore',
        confirmRestore: (name) => `Restore "${name}" from .archive into the skills root?`,
        maintain: 'Check',
        curate: 'Review',
        confirmCurate: 'Start a read-only review pass in the background? It calls a model and spends tokens.',
        churn: (patches, uses) => `${patches}p / ${uses}u`,
        recentReview: 'Latest review',
        noReport: 'No session review yet',
        reportTruncated: '(long report, showing the beginning)',
        curatorLast: 'Last curator pass',
        running: 'running…',
        settings: 'Settings',
        backToSkills: 'Back to skills',
        settingsIntro: 'Saved in the current profile. The panel and the Plugin Manager read and write the same file, not two copies; after saving here, the other view catches up on refresh.',
        settingsHeaderSub: 'Review, adoption and curator behaviour live here',
        settingsJumpTitle: "Jump to this plugin's settings form",
        settingsUnavailable: 'This profile does not expose a config form for the plugin.',
        settingsLoading: 'Reading configuration…',
        settingsNoChange: 'Nothing changed',
        settingsStale: 'The other view had newer values; loaded them.',
        settingsReadOnly: 'Configuration is read-only in this profile.',
        settingsTokenNote: 'Reviews and the curator start background agents and spend tokens. Empty auxModel follows the session model.',
        settingsFailed: 'Could not save',
        settingsSave: 'Save',
        settingsSaving: 'Saving…',
        settingsSaved: 'Saved; the plugin is reloading',
        settingsRestartNote: 'Saving reloads the plugin, so this panel briefly refreshes.',
        fieldGuidance: 'Prompt guidance for writing skills',
        fieldReviewEnabled: 'Enable session reviews',
        fieldReviewDryRun: 'Reports only, no skill edits',
        fieldCreationNudgeInterval: 'Review every N tool calls (0 = no automatic trigger)',
        fieldAuxProvider: 'Background model provider (empty = session model)',
        fieldAuxModel: 'Background model (empty = session model, can be expensive)',
        fieldDailyTokenBudget: 'Daily token cap (0 = unlimited)',
        fieldReviewStaging: 'Stage edits to user/high-use skills',
        fieldAutoManageSkills: 'Auto-adopt existing skills without an origin',
        fieldUserOwnedSkills: 'Skills never auto-managed (comma separated)',
        fieldCuratorEnabled: 'Enable idle curator',
        fieldCuratorDryRun: 'Curator reports only',
        fieldCuratorIntervalHours: 'Hours between curator passes',
        fieldCuratorMinIdleMinutes: 'Idle minutes before a curator pass',
      },
    }

    let preferChinese = null

    /**
     * Read the shell locale without assuming a snapshot field name: the id is
     * called something different depending on where the snapshot came from, and
     * a wrong guess here must never reach the component.
     */
    function isChinese(ctx) {
      if (preferChinese !== null) return preferChinese
      let value = ''
      try {
        const snapshot = ctx.locale.getLocale()
        value = String(snapshot?.id ?? snapshot?.locale ?? snapshot?.lang ?? snapshot?.language ?? '')
      } catch {
        value = ''
      }
      if (value === '' && typeof navigator !== 'undefined') value = String(navigator.language ?? '')
      // Unknown locale falls back to English, not Chinese: the public package is
      // installed by people who do not read Chinese. Only an explicit zh-* is 中文.
      preferChinese = /^zh/i.test(value)
      return preferChinese
    }

    function text(ctx) {
      return isChinese(ctx) ? TEXT.zh : TEXT.en
    }

    function sourceLabel(t, source) {
      return t.sourceLabels[source] ?? (source === '' ? t.sourceOther : source)
    }

    /**
     * Why a staged change is waiting. Legacy records carry the retired
     * `high-use` / `protected` tiers, so an unknown value is shown as-is
     * instead of being relabelled.
     */
    /** The readable half of a pending id (`<time36>-<uuid8>`). */
    function shortPendingId(id) {
      const at = String(id ?? '').indexOf('-')
      return at === -1 ? String(id ?? '') : String(id).slice(at + 1)
    }

    function tierLabel(t, tier) {
      if (tier === 'user-authored') return t.tierUser
      if (tier === 'frontmatter') return t.tierFrontmatter
      if (tier === 'structural') return t.tierStructural
      return String(tier ?? '')
    }

    /** One short date, or nothing when the stamp is missing or unreadable. */
    function shortDate(value) {
      const at = Date.parse(String(value ?? ''))
      if (!Number.isFinite(at)) return ''
      try {
        return new Date(at).toLocaleDateString()
      } catch {
        return ''
      }
    }

    /** Usage facts worth showing: use, churn, idle, and outcome signals. */
    function statsText(t, stats) {
      if (stats === null || typeof stats !== 'object') return ''
      const parts = [t.loads(stats.useCount ?? 0), t.patches(stats.patchCount ?? 0)]
      if ((stats.cleanUses ?? 0) > 0 || (stats.frictionUses ?? 0) > 0) {
        parts.push(t.clean(stats.cleanUses ?? 0), t.friction(stats.frictionUses ?? 0))
      }
      const last = shortDate(stats.lastUsedAt)
      if (last !== '') parts.push(`${t.lastUsed} ${last}`)
      return parts.join(' · ')
    }

    // ---------------------------------------------------------------- icon ----

    function SkillRailIcon(props) {
      const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 18
      const stroke = props?.active === true ? 'var(--dsw-alias-brand-primary)' : 'currentColor'
      const shared = {
        stroke,
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        fill: 'none',
      }
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          'aria-hidden': true,
          focusable: false,
          style: { display: 'block' },
        },
        h('path', { ...shared, d: 'M12 3 3.4 7.2 12 11.4l8.6-4.2L12 3Z' }),
        h('path', { ...shared, d: 'm3.4 12.1 8.6 4.2 8.6-4.2' }),
        h('path', { ...shared, d: 'm3.4 16.6 8.6 4.2 8.6-4.2' }),
      )
    }

    // --------------------------------------------------------------- panel ----
    const CSS = `
.sm-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
}
.sm-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 22px 24px 12px;
}
.sm-head-main { flex: 1; min-width: 0; }
.sm-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 24px;
}
.sm-sub {
  margin: 2px 0 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.sm-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.sm-button {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 20px;
  padding: 3px 10px;
  border-radius: 6px;
  cursor: pointer;
}
.sm-button:hover {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
  border-color: var(--dsw-alias-border-l2);
}
.sm-button:disabled { cursor: default; opacity: 0.55; }
.sm-search {
  margin: 0 24px 10px;
  appearance: none;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  padding: 6px 10px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  outline: none;
}
.sm-search::placeholder { color: var(--dsw-alias-label-secondary); }
.sm-search:focus { border-color: var(--dsw-alias-brand-primary); }
.sm-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 2px 16px 28px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sm-note {
  padding: 28px 8px;
  text-align: center;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
}
.sm-error { color: var(--dsw-alias-state-error-primary); }
.sm-row {
  appearance: none;
  text-align: left;
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 9px 10px;
  cursor: pointer;
  display: block;
  width: 100%;
}
.sm-row:hover { background: var(--dsw-alias-bg-layer-1); }
.sm-row[data-open='true'] { background: var(--dsw-alias-bg-layer-1); border-color: var(--dsw-alias-border-l1); }
.sm-row-top { display: flex; align-items: baseline; gap: 8px; }
.sm-name {
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  min-width: 0;
}
.sm-badge {
  flex: none;
  font-size: 11px;
  line-height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.sm-desc {
  margin: 2px 0 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.sm-row[data-open='true'] .sm-desc {
  display: block;
  overflow: visible;
  -webkit-line-clamp: unset;
}
.sm-meta {
  margin: 6px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
  word-break: break-all;
  opacity: 0.85;
}
.sm-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.sm-tool {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11.5px;
  line-height: 18px;
  padding: 2px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.sm-tool:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary); }
.sm-tool:disabled { opacity: 0.5; cursor: default; }
.sm-tool[data-danger='true']:hover { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.sm-section {
  margin: 8px 16px 4px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 8px 10px;
}
.sm-section-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.sm-section-sub { font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-secondary); }
.sm-pending-item {
  padding: 7px 0;
  border-top: 1px solid var(--dsw-alias-border-l1);
  margin-top: 6px;
}
.sm-pending-item:first-of-type { border-top: 0; margin-top: 2px; }
.sm-pending-title { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.sm-pending-name { font-size: 12.5px; font-weight: 600; word-break: break-all; }
.sm-pending-meta { margin: 3px 0 0; font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); word-break: break-all; }
.sm-diff {
  margin: 6px 0 0;
  padding: 6px 8px;
  max-height: 220px;
  overflow: auto;
  border-radius: 6px;
  background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l1);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}
.sm-diff-line[data-kind='+'] { color: var(--dsw-alias-state-success-primary); }
.sm-diff-line[data-kind='-'] { color: var(--dsw-alias-state-error-primary); }
.sm-diff-more { color: var(--dsw-alias-label-secondary); }
.sm-preview {
  margin: 8px 0 0;
  padding: 8px 10px;
  max-height: 340px;
  overflow: auto;
  border-radius: 8px;
  background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l1);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--dsw-alias-label-primary);
}
.sm-preview-files { margin: 6px 0 0; font-size: 11px; color: var(--dsw-alias-label-secondary); word-break: break-all; }
.sm-collapse { margin: 4px 0 0; }
.sm-tag {
  font-size: 10.5px;
  line-height: 15px;
  padding: 0 5px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
/* A dependency whose proposal already left the queue: approving this one will fail. */
.sm-tag-warn {
  border-color: var(--dsw-alias-state-warning-primary);
  color: var(--dsw-alias-state-warning-primary);
}
.sm-notice {
  margin: 6px 24px 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}
.sm-notice[data-error='true'] { color: var(--dsw-alias-state-error-primary); }
.sm-foot {
  padding: 0 24px 18px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
}
.sm-settings {
  padding: 4px 24px 18px;
  overflow: auto;
}
.sm-settings-note {
  margin: 6px 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
}
.sm-settings-note[data-warn='true'] { color: var(--dsw-alias-state-error-primary); }
.sm-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin: 12px 0;
}
.sm-field-label {
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}
.sm-field-hint {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.sm-input {
  box-sizing: border-box;
  width: 100%;
  padding: 7px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
}
.sm-input:focus {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.sm-check {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 10px 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.sm-settings-actions {
  display: flex;
  gap: 8px;
  margin: 16px 0 8px;
}
.sm-jump {
  appearance: none;
  font: inherit;
  font-size: 12px;
  line-height: 1;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.sm-jump:hover {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
[data-skill-manage-settings][data-flash='1'] {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 6px;
  border-radius: 8px;
}
`

    /**
     * A controlled field. Text and number inputs keep a local draft and commit
     * on blur or Enter, so typing does not post on every keystroke.
     */
    function ConfigInput(props) {
      const { kind, label, value, onChange, disabled } = props
      const [draft, setDraft] = useState(kind === 'boolean' ? '' : String(value ?? ''))
      useEffect(() => {
        if (kind !== 'boolean') setDraft(String(value ?? ''))
      }, [value, kind])
      const commit = () => {
        if (disabled || kind === 'boolean') return
        if (kind === 'number') {
          if (draft.trim() === '') {
            setDraft(String(value ?? ''))
            return
          }
          const next = Number(draft)
          if (!Number.isFinite(next)) {
            setDraft(String(value ?? ''))
            return
          }
          onChange(next)
          return
        }
        if (kind === 'list') {
          onChange(draft.split(',').map((item) => item.trim()).filter((item) => item !== ''))
          return
        }
        onChange(draft)
      }
      if (kind === 'boolean') {
        return h(
          'label',
          { className: 'sm-check' },
          h('input', {
            type: 'checkbox',
            checked: value === true,
            disabled,
            onChange: (event) => onChange(event.target.checked),
          }),
          h('span', null, label),
        )
      }
      return h(
        'label',
        { className: 'sm-field' },
        h('span', { className: 'sm-field-label' }, label),
        h('input', {
          className: 'sm-input',
          type: kind === 'number' ? 'number' : 'text',
          value: draft,
          disabled,
          spellCheck: false,
          onChange: (event) => setDraft(event.target.value),
          onBlur: commit,
          onKeyDown: (event) => {
            if (event.key === 'Enter') event.target.blur()
          },
        }),
      )
    }

    /**
     * The bundle page draws its README document in a fixed slot that sits
     * before everything a plugin can register, so the settings form can only
     * ever live below it. This head-of-page button takes the one thing a
     * contributed entry can still do: jump to the form in a single click.
     */
    function SettingsJump(props) {
      const subject = props?.subject
      if (subject?.kind !== 'bundle' || subject?.pkg?.name !== 'dsh-skill-curator') return null
      const t = text(clientContext)
      const jump = () => {
        if (typeof document === 'undefined') return
        const node = document.querySelector('[data-skill-manage-settings]')
        if (node === null) return
        node.scrollIntoView({ behavior: 'smooth', block: 'start' })
        node.setAttribute('data-flash', '1')
        setTimeout(() => node.removeAttribute('data-flash'), 1400)
      }
      return h(
        React.Fragment,
        null,
        h('style', { key: 'sm-style' }, CSS),
        h('button', { type: 'button', className: 'sm-jump', onClick: jump, title: t.settingsJumpTitle }, t.settings),
      )
    }

    /** Thousands separators for the token figures; the locale is not worth chasing here. */
    function tally(value) {
      return Number(value || 0).toLocaleString('en-US')
    }

    /**
     * Shallow equality that also covers the string-list fields. Used to decide
     * which fields a save should send: posting untouched fields would overwrite
     * whatever the other copy of this form saved in the meantime.
     */
    function sameValue(a, b) {
      if (Array.isArray(a) || Array.isArray(b)) {
        return (
          Array.isArray(a) &&
          Array.isArray(b) &&
          a.length === b.length &&
          a.every((item, index) => item === b[index])
        )
      }
      return a === b
    }

    function sameDraft(a, b) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)])
      for (const key of keys) {
        if (!sameValue(a[key], b[key])) return false
      }
      return true
    }

    /**
     * The settings form. It is mounted twice — once inside the skill panel and
     * once on this bundle's page in the Plugin Manager — but there is only one
     * document behind it: the profile's config row. Both copies read and write
     * through the same Host route, so there is nothing to keep in sync beyond
     * a refresh; what they must not do is clobber each other.
     *
     * Two rules make that safe:
     *
     *   - a save posts only the fields this copy actually changed relative to
     *     what it loaded, so an unrelated edit made in the other copy survives;
     *   - a copy with no unsaved edits re-reads when the window regains focus,
     *     so switching views shows the truth without a manual refresh.
     *
     * A same-field edit in both copies is last-writer-wins, which is the only
     * honest behaviour without a revision token from the Host.
     */
    function SettingsView(props) {
      const { t, onClose } = props
      const [phase, setPhase] = useState('loading')
      const [draft, setDraft] = useState({})
      const [baseline, setBaseline] = useState(null)
      // Today's spend, read with the values it governs.
      const [budget, setBudget] = useState(null)
      const [failure, setFailure] = useState('')
      const [notice, setNotice] = useState('')
      const [saving, setSaving] = useState(false)
      const alive = useRef(true)
      // Bumped by every edit, so a refresh that lands mid-typing is dropped.
      const editSeq = useRef(0)

      const read = useCallback(async () => {
        const response = await fetch(CONFIG_ENDPOINT, {
          cache: 'no-store',
          headers: { accept: 'application/json' },
        })
        const body = await response.json().catch(() => null)
        if (!response.ok || body === null || body.ok === false) {
          throw new Error(body?.error ?? `HTTP ${response.status}`)
        }
        return { value: { ...(body.value ?? {}) }, budget: body.budget ?? null }
      }, [])

      const adopt = useCallback((value) => {
        setDraft({ ...value })
        setBaseline({ ...value })
      }, [])

      const load = useCallback(() => {
        setPhase('loading')
        setFailure('')
        read()
          .then((payload) => {
            if (!alive.current) return
            adopt(payload.value)
            setBudget(payload.budget)
            setPhase('ready')
          })
          .catch((error) => {
            if (!alive.current) return
            setFailure(String(error?.message ?? error))
            setPhase('error')
          })
      }, [adopt, read])

      useEffect(() => {
        alive.current = true
        load()
        return () => {
          alive.current = false
        }
      }, [load])

      const dirtyKeys = useMemo(() => {
        if (baseline === null) return []
        return Object.keys(draft).filter((key) => !sameValue(draft[key], baseline[key]))
      }, [baseline, draft])

      // The focus handler reads these without re-subscribing on every keystroke.
      const dirtyRef = useRef(dirtyKeys)
      dirtyRef.current = dirtyKeys
      const baselineRef = useRef(baseline)
      baselineRef.current = baseline

      useEffect(() => {
        if (typeof document === 'undefined') return undefined
        const refresh = () => {
          if (typeof document.visibilityState === 'string' && document.visibilityState !== 'visible') return
          if (dirtyRef.current.length > 0) return
          const previous = baselineRef.current
          if (previous === null) return
          const seq = editSeq.current
          read()
            .then((payload) => {
              if (!alive.current || editSeq.current !== seq) return
              if (sameDraft(previous, payload.value)) {
                setBudget(payload.budget)
                return
              }
              adopt(payload.value)
              setBudget(payload.budget)
              setNotice(t.settingsStale)
            })
            .catch(() => {})
        }
        document.addEventListener('visibilitychange', refresh)
        window.addEventListener('focus', refresh)
        return () => {
          document.removeEventListener('visibilitychange', refresh)
          window.removeEventListener('focus', refresh)
        }
        // `t` only supplies one string; re-subscribing on locale change is cheap.
      }, [adopt, read, t])

      const update = (name, next) => {
        editSeq.current += 1
        setDraft((current) => ({ ...current, [name]: next }))
      }

      const save = async () => {
        if (dirtyKeys.length === 0) {
          setNotice(t.settingsNoChange)
          return
        }
        setSaving(true)
        setNotice('')
        const sent = { ...draft }
        const seq = editSeq.current
        try {
          // Only what changed here. Posting the whole form would undo whatever
          // the other copy saved while this one sat open.
          const patch = {}
          for (const key of dirtyKeys) patch[key] = draft[key]
          const response = await fetch(CONFIG_ENDPOINT, {
            method: 'POST',
            cache: 'no-store',
            headers: { 'content-type': 'application/json', 'x-skill-manage': '1' },
            body: JSON.stringify({ patch }),
          })
          const body = await response.json().catch(() => null)
          if (!response.ok || body === null || body.ok === false) {
            throw new Error(body?.error ?? `HTTP ${response.status}`)
          }
          if (!alive.current) return
          setBaseline(sent)
          setNotice(t.settingsSaved)
          refreshAfterReload(seq)
          if (onClose !== undefined) {
            setTimeout(() => {
              if (alive.current) onClose()
            }, 1200)
          }
        } catch (error) {
          if (alive.current) setNotice(`${t.settingsFailed}: ${String(error?.message ?? error)}`)
        } finally {
          if (alive.current) setSaving(false)
        }
      }

      /**
       * Saving restarts the plugin row, so the route is briefly gone. Re-read a
       * few times instead of once, and skip the result if the user kept typing.
       */
      const refreshAfterReload = useCallback(
        async (seq) => {
          for (let attempt = 0; attempt < 5; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 400 + attempt * 400))
            if (!alive.current) return
            try {
              const payload = await read()
              if (!alive.current) return
              if (editSeq.current === seq) adopt(payload.value)
              else setBaseline(payload.value)
              setBudget(payload.budget)
              return
            } catch {
              // Still restarting; try again.
            }
          }
        },
        [adopt, read],
      )

      // The panel is not the only mount: the Plugin Manager opens this form on
      // its own, so the stylesheet travels with the form instead of living
      // inside the panel tree.
      const shell = (node) => h(React.Fragment, null, h('style', { key: 'sm-style' }, CSS), node)

      if (phase === 'loading') {
        return shell(h('div', { className: 'sm-settings' }, h('p', { className: 'sm-settings-note' }, t.settingsLoading)))
      }
      if (phase === 'error') {
        return shell(
          h(
            'div',
            { className: 'sm-settings' },
            h('p', { className: 'sm-settings-note', 'data-warn': 'true' }, `${t.settingsUnavailable} ${failure}`),
            h('button', { className: 'sm-button', type: 'button', onClick: load }, t.retry),
          ),
        )
      }
      const fields = [
        ['guidance', 'boolean', t.fieldGuidance],
        ['reviewEnabled', 'boolean', t.fieldReviewEnabled],
        ['reviewDryRun', 'boolean', t.fieldReviewDryRun],
        ['creationNudgeInterval', 'number', t.fieldCreationNudgeInterval],
        ['auxProvider', 'text', t.fieldAuxProvider],
        ['auxModel', 'text', t.fieldAuxModel],
        ['dailyTokenBudget', 'number', t.fieldDailyTokenBudget],
        ['reviewStaging', 'boolean', t.fieldReviewStaging],
        ['autoManageSkills', 'boolean', t.fieldAutoManageSkills],
        ['userOwnedSkills', 'list', t.fieldUserOwnedSkills],
        ['curatorEnabled', 'boolean', t.fieldCuratorEnabled],
        ['curatorDryRun', 'boolean', t.fieldCuratorDryRun],
        ['curatorIntervalHours', 'number', t.fieldCuratorIntervalHours],
        ['curatorMinIdleMinutes', 'number', t.fieldCuratorMinIdleMinutes],
      ]
      const spend =
        budget !== null && typeof budget === 'object'
          ? budget.limit > 0
            ? `${t.budget}: ${tally(budget.used)} / ${tally(budget.limit)}${budget.passes > 0 ? ` · ${budget.passes} pass` : ''}`
            : `${t.budget}: ${tally(budget.used)}`
          : null
      return shell(
        h(
          'div',
          { className: 'sm-settings' },
          h('p', { className: 'sm-settings-note' }, t.settingsIntro),
          h('p', { className: 'sm-settings-note', 'data-warn': 'true' }, t.settingsTokenNote),
          spend === null ? null : h('p', { className: 'sm-settings-note' }, spend),
          ...fields.map(([name, kind, label]) =>
            h(ConfigInput, {
              key: name,
              kind,
              label,
              value: draft[name],
              disabled: saving,
              onChange: (next) => update(name, next),
            }),
          ),
          h(
            'div',
            { className: 'sm-settings-actions' },
            h('button', { className: 'sm-button', type: 'button', disabled: saving, onClick: () => void save() }, saving ? t.settingsSaving : t.settingsSave),
            // Only the in-panel copy has somewhere to go back to; the Plugin
            // Manager mounts the same form without a close target.
            onClose === undefined
              ? null
              : h('button', { className: 'sm-button', type: 'button', disabled: saving, onClick: onClose }, t.backToSkills),
          ),
          notice === '' ? null : h('p', { className: 'sm-settings-note' }, notice),
          h('p', { className: 'sm-settings-note' }, t.settingsRestartNote),
        ),
      )
    }

    function SkillManagerPanel(props) {
      const t = text(props?.ctx ?? clientContext)
      const [phase, setPhase] = useState('loading')
      const [payload, setPayload] = useState(null)
      const [failure, setFailure] = useState('')
      const [search, setSearch] = useState('')
      const [openName, setOpenName] = useState(null)
      const [notice, setNotice] = useState('')
      const [noticeError, setNoticeError] = useState(false)
      const [busyKey, setBusyKey] = useState('')
      // The read-only body drawer and the latest background report card.
      const [preview, setPreview] = useState(null)
      const [showReport, setShowReport] = useState(false)
      // The panel-owned config form for this plugin row.
      const [showSettings, setShowSettings] = useState(false)
      const alive = useRef(true)

      const load = useCallback(() => {
        setPhase((current) => (current === 'ready' ? 'refreshing' : 'loading'))
        setFailure('')
        fetch(ENDPOINT, { cache: 'no-store', headers: { accept: 'application/json' } })
          .then(async (response) => {
            const body = await response.json().catch(() => null)
            if (!response.ok || body === null || body.ok === false) {
              throw new Error(body?.error ?? `HTTP ${response.status}`)
            }
            if (!alive.current) return
            setPayload(body)
            setPhase('ready')
          })
          .catch((error) => {
            if (!alive.current) return
            setFailure(String(error?.message ?? error))
            setPhase('error')
          })
      }, [])

      useEffect(() => {
        alive.current = true
        load()
        return () => {
          alive.current = false
        }
      }, [load])

      /**
       * The panel's one mutating call. A custom header is what makes a
       * cross-site request impossible without a CORS preflight; the Host half
       * checks it too.
       */
      const send = useCallback(
        async (action, extra = {}) => {
          const response = await fetch(ACTION_ENDPOINT, {
            method: 'POST',
            cache: 'no-store',
            headers: {
              'content-type': 'application/json',
              'x-skill-manage': '1',
              accept: 'application/json',
            },
            body: JSON.stringify({ action, cwd: payload?.cwd, ...extra }),
          })
          const body = await response.json().catch(() => null)
          if (!response.ok || body === null || body.ok === false) {
            throw new Error(body?.error ?? `HTTP ${response.status}`)
          }
          return body
        },
        [payload?.cwd],
      )

      const act = useCallback(
        async (action, extra = {}) => {
          const key = `${action}:${extra.name ?? extra.id ?? ''}`
          setBusyKey(key)
          setNotice('')
          setNoticeError(false)
          try {
            const body = await send(action, extra)
            setNotice(body.message ?? t.actionDone)
            load()
          } catch (error) {
            if (!alive.current) return
            setNoticeError(true)
            setNotice(`${t.actionFailed}: ${String(error?.message ?? error)}`)
          } finally {
            if (alive.current) setBusyKey('')
          }
        },
        // `t` is one of two module constants; `payload` only supplies cwd.
        [load, send, t],
      )

      /** Toggle the read-only body drawer for one skill. */
      const togglePreview = async (name, scope) => {
        if (preview !== null && preview.name === name) {
          setPreview(null)
          return
        }
        setBusyKey(`preview:${name}`)
        setNotice('')
        setNoticeError(false)
        try {
          const body = await send('preview', { name, scope })
          if (!alive.current) return
          setPreview({
            name,
            text: String(body.text ?? ''),
            files: Array.isArray(body.files) ? body.files.map(String) : [],
            path: typeof body.path === 'string' ? body.path : '',
          })
        } catch (error) {
          if (!alive.current) return
          setNoticeError(true)
          setNotice(`${t.previewFailed}: ${String(error?.message ?? error)}`)
        } finally {
          if (alive.current) setBusyKey('')
        }
      }

      // The catalog changes underneath the panel: a skill is created, the curator
      // edits one overnight, another window deletes one. Re-reading when the page
      // regains focus keeps a stale list from being read as the current truth.
      useEffect(() => {
        const refresh = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          load()
        }
        if (typeof window !== 'undefined') window.addEventListener('focus', refresh)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refresh)
        return () => {
          if (typeof window !== 'undefined') window.removeEventListener('focus', refresh)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refresh)
        }
      }, [load])

      const skills = payload?.skills ?? []
      const filtered = useMemo(() => {
        const needle = search.trim().toLowerCase()
        if (needle === '') return skills
        return skills.filter(
          (skill) =>
            skill.name.toLowerCase().includes(needle) ||
            String(skill.description ?? '').toLowerCase().includes(needle),
        )
      }, [skills, search])

      const busy = phase === 'loading' || phase === 'refreshing'
      const pending = payload?.pending ?? []
      const recent = payload?.recent ?? []
      const archive = Array.isArray(payload?.archive) ? payload.archive : []
      const scopeFor = (skill) => (String(skill?.source ?? '').startsWith('project') ? 'project' : 'user')
      // Only skills that physically live under a user/project `.dsh/skills`
      // root can be written. Bundled, runtime, and preset-layer skills are
      // visible in the catalog but have no writable root, so the panel shows
      // them as read-only instead of offering an Adopt that must fail.
      const manageable = (skill) =>
        ['user-dsh', 'project-dsh'].includes(String(skill?.source ?? ''))
      const configuredUserOwned = new Set(
        Array.isArray(payload?.controls?.userOwnedSkills) ? payload.controls.userOwnedSkills.map(String) : [],
      )

      const actionButton = (skill, action, label, options = {}) => {
        const key = `${action}:${skill.name}`
        return h(
          'button',
          {
            key,
            className: 'sm-tool',
            type: 'button',
            'data-danger': options.danger === true ? 'true' : undefined,
            disabled: busyKey !== '' && busyKey !== key,
            onClick: (event) => {
              event.stopPropagation()
              if (options.confirm === true && typeof window !== 'undefined' && !window.confirm(options.confirmText)) return
              void act(action, { name: skill.name, scope: scopeFor(skill) })
            },
          },
          label,
        )
      }

      const renderPending = () => {
        if (pending.length === 0) return null
        // A proposal can be written on top of another one in the same queue; the
        // marker is what tells the approver which order will land.
        const queuedIds = new Set(pending.map((record) => record.id))
        return h(
          'section',
          { className: 'sm-section', key: 'pending' },
          h(
            'div',
            { className: 'sm-section-head' },
            `${t.pendingTitle} (${pending.length})`,
            h('span', { className: 'sm-section-sub' }, t.queued),
          ),
          ...pending.slice(0, 8).map((record) =>
            h(
              'div',
              { className: 'sm-pending-item', key: record.id },
              h(
                'div',
                { className: 'sm-pending-title' },
                h('span', { className: 'sm-pending-name' }, record.skill),
                h('span', { className: 'sm-tag' }, record.action),
                h('span', { className: 'sm-tag' }, tierLabel(t, record.tier)),
                record.dependsOn === undefined
                  ? null
                  : h(
                      'span',
                      { className: queuedIds.has(record.dependsOn) ? 'sm-tag' : 'sm-tag sm-tag-warn' },
                      queuedIds.has(record.dependsOn)
                        ? t.pendingAfter(shortPendingId(record.dependsOn))
                        : t.pendingAfterGone(shortPendingId(record.dependsOn)),
                    ),
                h('span', { className: 'sm-tag' }, record.actor),
              ),
              h(
                'p',
                { className: 'sm-pending-meta' },
                `${record.path}${record.reason ? ` · ${record.reason}` : ''} · ${shortDate(record.at)}`,
              ),
              record.diff?.rows?.length > 0
                ? h(
                    'div',
                    { className: 'sm-diff' },
                    ...record.diff.rows.map((row, index) =>
                      h(
                        'div',
                        { key: index, className: 'sm-diff-line', 'data-kind': row.kind },
                        `${row.kind} ${row.text}`,
                      ),
                    ),
                    record.diff.truncated
                      ? h('div', { className: 'sm-diff-more' }, `… ${record.diff.removed} removed / ${record.diff.added} added (truncated)` )
                      : null,
                  )
                : null,
              h(
                'div',
                { className: 'sm-tools' },
                h(
                  'button',
                  {
                    className: 'sm-tool',
                    type: 'button',
                    disabled: busyKey !== '' && busyKey !== `approve:${record.id}`,
                    onClick: () => void act('approve', { id: record.id }),
                  },
                  t.approve,
                ),
                h(
                  'button',
                  {
                    className: 'sm-tool',
                    type: 'button',
                    'data-danger': 'true',
                    disabled: busyKey !== '' && busyKey !== `reject:${record.id}`,
                    onClick: () => void act('reject', { id: record.id }),
                  },
                  t.reject,
                ),
              ),
            ),
          ),
        )
      }

      const renderRecent = () => {
        if (recent.length === 0) return null
        return h(
          'section',
          { className: 'sm-section', key: 'recent' },
          h('div', { className: 'sm-section-head' }, t.recentTitle),
          ...recent.slice(0, 8).map((entry) =>
            h(
              'div',
              { className: 'sm-pending-item', key: `${entry.id}:${entry.root ?? ''}` },
              h(
                'div',
                { className: 'sm-pending-title' },
                h('span', { className: 'sm-pending-name' }, entry.skill ?? entry.action),
                h('span', { className: 'sm-tag' }, entry.action),
                h('span', { className: 'sm-tag' }, entry.actor),
                entry.kind === 'rollback'
                  ? null
                  : entry.reverted !== undefined && entry.reverted !== null
                    ? h('span', { className: 'sm-tag' }, t.reverted)
                    : h(
                        'button',
                        {
                          className: 'sm-tool',
                          type: 'button',
                          disabled: busyKey !== '' && busyKey !== `undo:${entry.skill}`,
                          onClick: () =>
                            void act('undo', {
                              name: entry.skill,
                              id: entry.id,
                              // The project root is an explicit value; matching
                              // `.dsh` in the path marked every user root as
                              // project, because ~/.dsh/skills contains it too.
                              scope: entry.root === payload?.controls?.projectRoot ? 'project' : 'user',
                            }),
                        },
                        t.undo,
                      ),
              ),
              h(
                'p',
                { className: 'sm-pending-meta' },
                `${entry.id} · ${shortDate(entry.at)}${entry.reverted ? ` → ${entry.reverted}` : ''}`,
              ),
            ),
          ),
        )
      }

      /**
       * Archived bundles. The panel's archive button was a one-way door: the
       * skill left the list, and only a chat message could bring it back.
       */
      const renderArchive = () => {
        if (archive.length === 0) return null
        return h(
          'section',
          { className: 'sm-section', key: 'archive' },
          h(
            'div',
            { className: 'sm-section-head' },
            `${t.archivedTitle} (${archive.length})`,
            h('span', { className: 'sm-section-sub' }, '.archive'),
          ),
          ...archive.slice(0, 12).map((record) =>
            h(
              'div',
              { className: 'sm-pending-item', key: `${record.root ?? ''}:${record.name}` },
              h(
                'div',
                { className: 'sm-pending-title' },
                h('span', { className: 'sm-pending-name' }, record.name),
                h('span', { className: 'sm-tag' }, record.scope === 'project' ? 'project' : 'user'),
                h(
                  'button',
                  {
                    className: 'sm-tool',
                    type: 'button',
                    disabled: busyKey !== '' && busyKey !== `restore:${record.name}`,
                    onClick: () => {
                      if (typeof window !== 'undefined' && !window.confirm(t.confirmRestore(record.name))) return
                      void act('restore', { name: record.name, scope: record.scope })
                    },
                  },
                  t.restore,
                ),
              ),
              h('p', { className: 'sm-pending-meta' }, record.root ?? ''),
            ),
          ),
        )
      }

      /** The newest background pass, collapsed by default. */
      const renderReport = () => {
        const latest = payload?.reports?.review?.latest
        const curator = payload?.reports?.curator
        if (latest === undefined && curator === undefined) return null
        return h(
          'section',
          { className: 'sm-section', key: 'report' },
          h(
            'div',
            { className: 'sm-section-head' },
            h(
              'button',
              {
                className: 'sm-button sm-collapse',
                type: 'button',
                onClick: () => setShowReport(!showReport),
              },
              showReport ? t.hidePreview : t.recentReview,
            ),
            latest === undefined
              ? h('span', { className: 'sm-section-sub' }, t.noReport)
              : h('span', { className: 'sm-section-sub' }, `${latest.name} · ${shortDate(latest.at)}`),
            curator?.lastRunAt
              ? h('span', { className: 'sm-section-sub' }, `${t.curatorLast} ${shortDate(curator.lastRunAt)}`)
              : null,
          ),
          showReport && latest !== undefined
            ? h(
                'div',
                { className: 'sm-preview' },
                String(latest.text ?? ''),
                latest.truncated === true ? `\n${t.reportTruncated}` : null,
              )
            : null,
          showReport && latest === undefined ? h('p', { className: 'sm-pending-meta' }, t.noReport) : null,
        )
      }

      return h(
        'div',
        { className: 'sm-root' },
        h('style', { key: 'sm-style' }, CSS),
        h(
          'header',
          { className: 'sm-head', key: 'head' },
          h(
            'div',
            { className: 'sm-head-main' },
            h('h1', { className: 'sm-title' }, showSettings ? t.settings : t.title),
            h(
              'p',
              { className: 'sm-sub' },
              showSettings ? t.settingsHeaderSub : t.subtitle,
              showSettings || phase !== 'ready' ? '' : ` · ${t.count(skills.length)}`,
              showSettings || payload?.complete !== false ? '' : ` · ${t.truncated}`,
            ),
          ),
          h(
            'div',
            { className: 'sm-actions' },
            h(
              'button',
              {
                className: 'sm-button',
                type: 'button',
                title: t.settings,
                onClick: () => setShowSettings((current) => !current),
              },
              showSettings ? t.backToSkills : t.settings,
            ),
            // Catalog actions belong to the catalog; the settings view keeps
            // only the way back.
            showSettings
              ? null
              : h(
                  'button',
                  {
                    className: 'sm-button',
                    type: 'button',
                    disabled: busy,
                    title: t.maintain,
                    onClick: () => void act('maintain', { scope: 'user', dry_run: true }),
                  },
                  t.maintain,
                ),
            showSettings
              ? null
              : h(
                  'button',
                  {
                    className: 'sm-button',
                    type: 'button',
                    disabled: busy,
                    title: t.curate,
                    onClick: () => {
                      if (typeof window !== 'undefined' && !window.confirm(t.confirmCurate)) return
                      void act('curate', { scope: 'user', dry_run: true })
                    },
                  },
                  t.curate,
                ),
            showSettings
              ? null
              : h(
                  'button',
                  {
                    className: 'sm-button',
                    type: 'button',
                    disabled: busy,
                    onClick: load,
                    title: t.refresh,
                  },
                  t.refresh,
                ),
          ),
        ),
        showSettings
          ? h(SettingsView, { key: 'settings', t, onClose: () => setShowSettings(false) })
          : h('input', {
              key: 'search',
              className: 'sm-search',
              type: 'search',
              value: search,
              placeholder: t.search,
              spellCheck: false,
              onChange: (event) => setSearch(event.target.value),
            }),
        showSettings
          ? null
          : notice !== ''
            ? h(
                'div',
                { key: 'notice', className: 'sm-notice', 'data-error': noticeError ? 'true' : undefined },
                notice,
              )
            : null,
        showSettings
          ? null
          : h(
          'div',
          { className: 'sm-list', key: 'list' },
          renderReport(),
          renderPending(),
          phase === 'loading'
            ? h('div', { className: 'sm-note' }, t.loading)
            : phase === 'error'
              ? h(
                  'div',
                  { className: 'sm-note sm-error' },
                  `${t.failed}：${failure}`,
                  h('br'),
                  h(
                    'button',
                    {
                      className: 'sm-button',
                      type: 'button',
                      style: { marginTop: '10px' },
                      onClick: load,
                    },
                    t.retry,
                  ),
                )
              : filtered.length === 0
                ? h('div', { className: 'sm-note' }, t.empty)
                : filtered.map((skill) =>
                    h(
                      'div',
                      {
                        key: skill.name,
                        role: 'button',
                        tabIndex: 0,
                        className: 'sm-row',
                        'data-open': openName === skill.name ? 'true' : 'false',
                        onClick: () => setOpenName(openName === skill.name ? null : skill.name),
                        onKeyDown: (event) => {
                          // A nested action button handles its own Enter/Space;
                          // do not also toggle the row.
                          if (event.target !== event.currentTarget) return
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            setOpenName(openName === skill.name ? null : skill.name)
                          }
                        },
                      },
                      h(
                        'div',
                        { className: 'sm-row-top' },
                        h('span', { className: 'sm-name' }, skill.name),
                        Number(skill.pending ?? 0) > 0
                          ? h('span', { className: 'sm-badge' }, t.pendingBadge(skill.pending))
                          : null,
                        skill.stats?.origin === 'adopted'
                          ? h('span', { className: 'sm-badge' }, t.adopted)
                          : skill.stats?.origin === 'agent-review' || skill.stats?.origin === 'agent-chat'
                            ? h('span', { className: 'sm-badge' }, t.agentOwned)
                            : skill.stats?.origin === 'user'
                              ? h('span', { className: 'sm-badge' }, t.userOwned)
                              : null,
                        manageable(skill) ? null : h('span', { className: 'sm-badge' }, t.readOnly),
                        skill.stats?.locked === true ? h('span', { className: 'sm-badge' }, t.locked) : null,
                        skill.stats?.pinned === true ? h('span', { className: 'sm-badge' }, t.pinned) : null,
                        skill.stats?.state === 'stale' ? h('span', { className: 'sm-badge' }, t.stale) : null,
                        // A skill edited far more than it is loaded is the row a
                        // human should look at first; without the pair the
                        // number is invisible unless the row is opened.
                        Number(skill.stats?.patchCount ?? 0) >= 10 && Number(skill.stats?.useCount ?? 0) <= 2
                          ? h('span', { className: 'sm-badge' }, t.churn(skill.stats.patchCount, skill.stats.useCount ?? 0))
                          : null,
                        h('span', { className: 'sm-badge' }, sourceLabel(t, String(skill.source ?? ''))),
                      ),
                      h('p', { className: 'sm-desc' }, String(skill.description ?? '') || t.noDescription),
                      openName === skill.name && statsText(t, skill.stats) !== ''
                        ? h('p', { className: 'sm-meta' }, statsText(t, skill.stats))
                        : null,
                      openName === skill.name
                        ? manageable(skill)
                          ? h(
                              'div',
                              { className: 'sm-tools' },
                              h(
                                'button',
                                {
                                  className: 'sm-tool',
                                  type: 'button',
                                  disabled: busyKey !== '' && busyKey !== `preview:${skill.name}`,
                                  onClick: (event) => {
                                    event.stopPropagation()
                                    void togglePreview(skill.name, scopeFor(skill))
                                  },
                                },
                                preview !== null && preview.name === skill.name ? t.hidePreview : t.preview,
                              ),
                              actionButton(
                                skill,
                                skill.stats?.pinned === true ? 'unpin' : 'pin',
                                skill.stats?.pinned === true ? t.unpin : t.pin,
                              ),
                              actionButton(
                                skill,
                                skill.stats?.locked === true ? 'unlock' : 'lock',
                                skill.stats?.locked === true ? t.unlock : t.lock,
                              ),
                              skill.stats?.origin === 'adopted' || skill.stats?.origin === 'agent-review' || skill.stats?.origin === 'agent-chat'
                                ? actionButton(skill, 'unadopt', t.unadopt, { danger: true })
                                : skill.stats?.origin === 'user'
                                  ? configuredUserOwned.has(skill.name)
                                    ? h('span', { className: 'sm-tag' }, t.userOwned)
                                    : actionButton(skill, 'adopt', t.adopt)
                                  : actionButton(skill, 'adopt', t.adopt),
                              actionButton(skill, 'archive', t.archive, {
                                danger: true,
                                confirm: true,
                                confirmText: t.confirmArchive(skill.name),
                              }),
                            )
                          : h(
                              'div',
                              { className: 'sm-tools' },
                              h('span', { className: 'sm-tag' }, t.readOnly),
                              h(
                                'button',
                                {
                                  className: 'sm-tool',
                                  type: 'button',
                                  disabled: busyKey !== '' && busyKey !== `preview:${skill.name}`,
                                  onClick: (event) => {
                                    event.stopPropagation()
                                    void togglePreview(skill.name, 'user')
                                  },
                                },
                                preview !== null && preview.name === skill.name ? t.hidePreview : t.preview,
                              ),
                            )
                        : null,
                      openName === skill.name && preview !== null && preview.name === skill.name
                        ? h(
                            'div',
                            { key: `preview:${skill.name}` },
                            h('div', { className: 'sm-preview' }, preview.text),
                            h(
                              'p',
                              { className: 'sm-preview-files' },
                              `${t.files}: ${preview.files.length === 0 ? t.noFiles : preview.files.join(', ')}`,
                            ),
                            preview.path !== '' ? h('p', { className: 'sm-preview-files' }, preview.path) : null,
                          )
                        : null,
                      openName === skill.name
                        ? h(
                            'p',
                            { className: 'sm-meta' },
                            skill.provider ? `${t.host}: ${skill.provider}` : '',
                            skill.provider && skill.path ? ' · ' : '',
                            skill.path ?? '',
                          )
                        : null,
                    ),
                  ),
          renderArchive(),
          renderRecent(),
        ),
        showSettings
          ? null
          : payload?.budget !== undefined && payload.budget !== null
            ? h(
                'div',
                { className: 'sm-foot', key: 'foot' },
                `${t.budget}: ${payload.budget.used ?? 0}${
                  payload.budget.limit > 0 ? ` / ${payload.budget.limit}` : ''
                } · ${payload.budget.passes ?? 0} pass(es)`,
              )
            : null,
      )
    }

    // The plugin context is captured once so the label thunk and the panel can
    // share it; nothing here mutates it.
    let clientContext = {}

    return {
      inject: ['slots'],
      apply(ctx) {
        clientContext = ctx
        isChinese(ctx)
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 20,
              label: () => text(ctx).title,
            },
            SkillRailIcon,
          ),
        )
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, SkillManagerPanel),
        )
        // The bundle's own configuration page, keyed by the package name, so the
        // controls also sit where every other plugin keeps its settings: this
        // bundle's page in the Plugin Manager. DSH does not auto-render a Config
        // schema for third-party rows, so the section is ours to draw.
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            { name: 'plugins.bundle.config', key: 'dsh-skill-curator' },
            (props) => h('div', { 'data-skill-manage-settings': '1' }, h(SettingsView, { ...props, t: text(ctx) })),
          ),
        )
        // The README document is drawn before this section and cannot be moved,
        // so the head of the page gets a button that jumps straight to it.
        ctx.slots.inject('plugins.detail.actions', () =>
          ctx.slots.register(
            { name: 'plugins.detail.actions', id: 'skill-manage-settings', order: 10 },
            SettingsJump,
          ),
        )
      },
    }
  },
})
