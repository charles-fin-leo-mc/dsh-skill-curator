# 架构与实现

本文写给要改代码或排查问题的人。用户向说明在 [README](../README.md)。行为以代码为准；这里解释为什么是这样。

## 1. 运行时形态

插件分两半：

| 半 | 文件 | 职责 |
|---|---|---|
| Host | `index.js` + `lib/` | 注册 `skill_manage` 工具、拦截 turn 边界、起后台 fork、挂 HTTP 路由、跑 curator 定时器 |
| Client | `client.js` | 通过 `window.__ModuleLoader__` 注册左侧栏面板与主区视图，只读 fetch 宿主路由 |

Host 只用 `node:*` 原生模块；Client 只 `require('react')` 并用 DSH 的主题变量。没有构建步骤，`index.js` / `client.js` / `lib/` 就是发布产物。

插件不注册运行时技能。技能的唯一真相是磁盘上的 `SKILL.md`，`@deepseek-ai/dsh-skill-filesystem` 负责发现，`@deepseek-ai/dsh-tool-skill` 在每步重算目录。因此重启不改变任何行为，也不存在「插件里的技能」和「文件里的技能」两份状态。

### 关键宿主服务

| 服务 | 用途 | 缺失时 |
|---|---|---|
| `skills` | `snapshot()` 取当前层链目录 | 面板目录为空，工具仍可用 |
| `agentPresets` | `acquireScope(presetId)` / `composeFrom` | 种子 fork 无法复刻预设 |
| `agentLoop.createAgent` | 起审查 / curator / 探针 | 审查与 curator 不可用 |
| `agentDefaultModel` | 辅助模型留空时的默认路由 | 回落到会话模型 |
| `tools.restrict` | 把后台 fork 收成单工具 | 审查直接失败，不降级放权 |
| `webServer` | 面板两条路由 | `ctx.inject` 等它出现，工具本身照常激活 |
| `workspaceRegistry.archiveSession` | 收尾清理后台会话 | 侧栏可能多一条空会话 |

`webServer` 在冷启动时可能晚于 profile bundle 激活，所以不能一次性 `ctx.get('webServer')`；用 `ctx.inject` 在服务出现时挂载。

## 2. 工具面与写入安全

### 2.1 动作

`skill_manage` 的 action 见 README。实现上的共同约定：

- `scope` 缺省为 `user`；`project` 写到最近的 `.git` 祖先下的 `.dsh/skills`。
- 名字只允许 `[a-z0-9][a-z0-9-]*`，防路径逃逸。
- `show` 是唯一的读入口，同时承担「写前已读」标记。
- 所有写操作返回回执，回执里带落盘路径、正文长度和 lint findings。

### 2.2 三处并发防护

| 机制 | 防的是什么 |
|---|---|
| 写入车道 `withWriteLock` | 父 agent、子 agent、后台 curator 同时写同一技能。`patch` 是整文件读-改-写，没有车道时后写静默覆盖先写，双方都收到 `Wrote …` |
| 内容比对 `expected` | 读到之后文件被外部改过（手改、`write` 工具、另一个进程）。拒绝写入，要求重读 |
| `createFile` | 预检 `stat` 之后、真正落盘之前冒出来的同名 bundle。用硬链接发布，目标已存在就是 `EEXIST`，绝不覆盖 |

同一车道**不覆盖** `curate` 这类「起一个子 agent 再等它」的流程：子 agent 调的是同一个 `skill_manage`，持锁等待会自己锁死自己。所以 `rollback` 加锁、`curate` 不加锁。

### 2.3 frontmatter 与渲染

`rewrite` 不是按固定字段重新渲染，而是逐行保留原 frontmatter，只替换它拥有的 `name` / `description` / `when_to_use` 和正文。旧实现会抹掉 `user-invocable`、`disable-model-invocation`、`version`、`tags`、`allowed-tools`；抹掉一个 invocation 开关，等于静默改变谁能加载这条技能。

自由文本一律按 YAML 双引号标量编码。`description: Use when: ...` 是非法 YAML，`skill-filesystem` 会静默跳过整个 bundle，而工具回报「写成功」——所以所有写入落盘后都做一次读回校验。

`patch` 的单次替换走函数形式，替换值原样落盘；`String.replace(old, new)` 会把 `$&`、`$1` 当捕获组引用，静默改写正文。

两种拒绝、不落盘的情况：

1. patch 会删掉 `name` 或 `description`（缺任一个，discovery 就跳过整个 bundle）；
2. 渲染结果读不回来（写完却永远不可见，比报错更糟）。

### 2.4 体检与查重

`lintSkill` 只警告，不拦：description 超过 60 字、正文超过 24k 字符、为空、残留 PR 号 / commit hash / 日期 / session id、写了本机绝对路径、附属文件超过 60 个，以及「偏好句式占主导且没有过程性内容」。

`create` 时查重两个信号：

| 信号 | 算法 | 阈值 |
|---|---|---|
| 名字 | 词集合 Jaccard + 前缀包含 | ≥ 60% 软拦截 |
| 描述 | 字符二元组 Jaccard（中文可比） | ≥ 62% 软拦截 |

软拦截不是否决：第一次只回清单，模型可以带 `confirm_new: true` 再调一次。描述为什么用 Jaccard 而不是包含度——英文套话 `use when the user`、`not for` 会把无关技能的包含度推到 0.74，Jaccard 最高只有 0.43。

## 3. 会话沉淀审查

这一层对齐 hermes 的 creation nudge，解决「技能库自动增长不能依赖主模型记得写」。

### 3.1 触发

`tools/result` 按 agent 累计工具调用次数；主模型自己调用 `skill_manage` 就把该 agent 的计数清零。`agent/turn-stopping`（turn 即将关闭、模型不再欠回复）判一次 `creationNudgeInterval`，到了才起审查。计数跨 turn 累计，进程重启清零。

两道防「连审」的闸：

- `reviewCooldownMinutes`（默认 30）：同一会话两次审查之间的冷却；冷却期间计数器保持满格，不丢触发。
- `reviewMaxWritesPerSkill`（默认 2）：单次审查里同一技能最多改两次，超过直接拒绝并要求合并成一次编辑。

### 3.2 种子 fork

先等 400ms 让 turn 消息落盘，再读父会话的 durable log。审查优先走带种子的 fork：取整条事件前缀直到最后一个已闭合的 turn，补 `session/end-seed` 标记，连同 `inheritedEventCount`、`meta.parentSession`、`meta.isSeeded` 交给 `agentLoop.createAgent`。子会话以父会话的结构化历史开场，工具调用参数和工具结果都在，不是摘要。

`runtime-context` 快照每步重渲染，`cwd` 取父会话 header 里的值，这些只影响尾部。完整 seed 默认不按事件数截断（`reviewSeedMaxEvents: 0`），预算按父会话真实 prompt 尺寸计：取日志里最后一条 `usage`，用 `inputTokens + cacheReadTokens + cacheWriteTokens` 计价。预算 800,000 token。超预算、没有闭合边界或挂载失败时重试 3 次；仍不行就降级为蒸馏/有界转录。

### 3.3 工具边界

seeded 与降级路径一律 `tools.restrict({ allow: ['skill_manage'] })`。路由与 preset 组合仍然复制（fork 读起来像同一会话），但工具声明不为「可能命中前缀缓存」让路：seeded fork 是新 session，没有可复用的前缀缓存，实测首请求 `cacheReadTokens = 0`。

### 3.4 审查输入：seed / distill / degrade

- `seed`：完整继承前缀，失败再降级；
- `distill`（`lib/distill.js`）：只保留决策需要的东西——用户原话、assistant 结论、工具名与目标参数、工具报错、最后一轮结论；额外保留「报错后的第一次工具调用」和末尾 3 次成功调用（完整命令、edit/write 前后文本、最多 3 段 320 字成功摘录）；
- `auto`：短会话且没配辅助模型时走 seed，长会话或配了辅助模型时走蒸馏；
- `reviewDegrade`：seed 不可用时回退到 harness 压缩摘要 + 最近 `reviewDegradeMaxMessages` 条消息。

### 3.5 完成判定

审查不是「靠提示词自觉」：`patch` / `rewrite` / `delete` 和既有支持文件的覆盖/删除必须在本轮先用 `show` 读过精确目标。完成后只认两种结果：

1. 日志里有成功的技能修改动作；
2. 先调查过技能库，并明确输出 `RESULT: NO_CHANGE` 与 `REASON`。

普通问答、空报告、只写「没有可保存」都不算完成。无效首轮自动追加一次纠正回合，并丢弃首轮旧报告。

### 3.6 超时与交付

`reviewWaitMs`（默认 120 秒）只是父侧首轮等待上限；超时后转后台观察（20 秒轮询，`cleanupAfterMs` 默认 600 秒上限）。sidecar（`.md.json`）开跑先写 `running`，settle 时由 `onSettled` 覆写；后台观察达到上限时也走 `deliver()` 记一条 `timed-out`，不再静默清理。

报告在 `.curator/session-review-<时间戳>.md`，索引追加到 `.curator/SESSION-REVIEWS.md`，只留最近 20 份。索引 outcome 为 `changed` / `no-change` / `dry-run` / `invalid` / `unfinished`；sidecar 记 `status`、真实技能动作、调查次数、校验理由与 usage。

## 4. 成本模型

`auxProvider` / `auxModel` 给后台维护单独配模型；`reviewProvider` / `reviewModel`、`curatorProvider` / `curatorModel` 可分别覆盖。写成 `provider/model` 或分两个键都行。

**留空 = 跟随当前会话模型**：蒸馏/降级方式的 pass 取父会话最后一条 `usage` 里的模型选择；seeded pass 复用父会话的选择；curator 没有父会话，走默认模型。辅助模型无法共享父会话前缀缓存，所以 `auto` 在显式配了辅助模型时自动选蒸馏——这两个优化是配套的。

`dailyTokenBudget`（默认 2,000,000，`0` = 不限）是审查与 curator **共用**的 UTC 日桶：pass 启动前检查，settle 后按实际 `input + cacheRead + cacheWrite + output` 记账。超了就不起新 agent，当天不再反复重试；状态在 `.curator/budget.json`。熔断是硬闸，不是提示词。

记账按 `seq > inheritedEventCount` 过滤：seed 继承进来的父会话事件不算本次 pass。否则一次 seeded 审查会把父会话几百次请求、上亿 cacheRead 全算到自己头上，直接打爆日熔断。

## 5. 归因与闲置

`.usage.json` 记在每个技能根，形状：

```json
{ "use_count": 12, "patch_count": 3, "write_count": 15,
  "origin": "agent-chat", "created_at": "...",
  "last_used_at": "...", "last_patched_at": "...", "last_written_at": "...",
  "pinned": false, "locked": false }
```

计数来源两条：`skill` 工具被真正调用（`tools/result` 的 `result.isError === false`、名字合法、且该技能存在于本插件管理的根里），以及本插件的每次写。

- `clean_uses`：某会话加载了技能 X，到这个 turn 结束都没有编辑 X；
- `friction_uses`：加载 X 后，同一会话里又编辑了 X（内容过时、误导或不完整）；
- `friction_since_auto_patch`：最近一次后台自动编辑之后的摩擦次数；自动编辑会清零。

`clean` 在 turn 收尾结算，`agent/disposed` 只作兜底：桌面端会话多半是被切走或随进程关闭，等 disposed 会让干净加载永远是 0。

`idleDays` 只认**加载、人工编辑、创建**三个时间点，后台 `review` / `curator` 的自动 patch 不算活跃信号。否则一个从没被加载过的技能会被后台反复修补、闲置天数每次归零，永远躲过 stale/archive。老记录没有 `last_manual_patch_at` 时，用「最近一次 patch 不是最近一次自动 patch」判断。

`status` 点名三组：High churn / low use、Loaded but never patched、Written but never loaded。`curate` 的机械发现还会给「自动编辑后累计 ≥2 次摩擦」的 regression 提示，并带上账本里那次编辑的精确 id。

## 6. 来源状态与生命周期

### 6.1 三种来源

| origin | 面板 | 含义 | 自动归档 |
|---|---|---|---|
| `user` | 用户 | 人写的 / 显式收回的 | 否 |
| `agent-review` / `agent-chat` | Agent 创建 | 审查创建 / 自动纳管 | 是 |
| `adopted` | 已纳管 | 人显式交给 agent | 是 |

`agent-managed` 已退役，reconcile 时折成 `agent-chat`。

`autoManageSkills` 默认 `false`：可写根里没有 `origin` 的技能保持外部/只读，必须显式 `adopt` 或打开开关才会被纳管。打开后，无 `origin` 的技能在 reconcile 时迁成 `agent-chat`；`userOwnedSkills` 里点名的迁成 `user`，永不自动纳管。`unadopt` 写显式 `origin: user`，而不是删字段——删了会被下一次 reconcile 又迁成 `agent-chat`。

后台 `review` / `curator` 调 `adopt` / `unadopt` / `pin` / `unpin` / `lock` / `unlock` 一律硬拒绝：保护与纳管是人的决定，否则审查员看到 `unlock first` 的报错就能自己解冻。

### 6.2 Phase 1：零 token 生命周期

只处理受管来源，跳过 `pinned` / `locked` / `archiveGraceDays` 内的新技能；`rename` 到 `.archive/`（dot 目录不被 discovery 扫描，立刻退出 catalog）。`restore` 一步取回；目标已存在时拒绝覆盖。

## 7. 分级暂存审批

`reviewStaging: true`（默认）时，拦截条件看的是**改动形状**，不是技能有多常用：

- 改用户手写/导入的技能（`origin` 不是插件来源）→ 一律只写 `.curator/pending/<id>.json`，live 文件不动；
- 改 Agent 纳管技能的普通 `patch`（没碰 `name` / `description` / `when_to_use`）→ 直接落盘，靠 ledger 单条撤销兜底；
- 整篇 `rewrite`、`remove_file`、以及改触发词的 `patch` → 进 pending 等批准，因为这三类会静默改变技能何时被加载。

高频（`use_count ≥ reviewStageUseCount`，默认 8）不再逐条拦审批，只在 delete/archive 上保持人类决策：删除/归档没有暂存形态，后台对用户手写或高频技能直接拒绝。`reviewStageUseCount: 0` 是有效值，等于关掉这条保护（不再回退成 8）。

待审记录保存 before/after 两侧，`patch` 另存 `{old_string, new_string, replace_all}`。批准时先做 compare-and-swap；前态已不在时，只要锚点在最新文本里仍唯一，就把 patch 重放到当前内容上（账本 decision 记 `approved (rebased)`）。同一文件的第二条提案以第一条的 `after` 为 `before` 入队，并记下 `dependsOn`，所以按顺序批准必然落地；拒掉前一条后，后一条若锚点仍唯一就照常重放落地，锚点只在被拒那条的产物里时则拒绝并说明「它基于的那条提案已不在队列」，而不是误报「文件变了」。面板把 `dependsOn` 渲染成「依赖 <短 id>」，前置已不在队列时变警示色。

面板渲染有界行级 diff（公共前后缀裁掉，每行上限 500 字符），提供 Approve / Reject。

## 8. 账本与快照

每次成功写入追加一行 `.curator/ledger/ledger.jsonl`：`actor / action / skill / before-after sha256`。文本按哈希存进 `ledger/blobs/`；删整个 bundle 时拷进 `ledger/trash/<entry-id>/`（二进制附属文件用 utf8 存 blob 会损坏）。

`rollback entry=<id>` 按条目精确撤销：文件改回旧内容、删除的整包搬回（还原原目录名，不是 frontmatter 名）、新建的移进 trash。同一条 entry 只能撤销一次：撤销会追加一条 `kind: rollback` 的审计行并把原条目标成已撤销；第二次调用被拒绝。

账本有 `ledgerMaxBytes`（默认 5 MB）上限：超出后从最旧条目裁起，只保留仍被引用条目的 blob，并清理没有 entry 指向的 `trash/<id>/`。

整库状态用快照：curator 每次可能改库的 pass 之前，把整个技能目录复制到 `.curator/backups/curator-<时间戳>-pre-curator/`，保留 `curatorBackupKeep` 份。保留池按前缀分开（`curator-` / `rollback-` / `review-` 各算各的 keep），高频会话审查不会顶掉 curator 自己的备份。

恢复是**先物化、再换目录**：快照先整份复制到 `.curator/work/staging-<ts>/`，活树里每个 bundle 逐个 `rename` 进 `work/trash-<ts>/`，再把 staging 里的 `rename` 进来，最后删 trash。整棵树不会出现「删空再慢慢复制」的窗口；换入中途失败会把旧树 `rename` 回去。被恢复的那份快照在拍 safety 时受保护，不会被 prune 掉。回滚前会把当前树存成 `pre-rollback-to-<目标>`，所以回滚本身也可撤销。

## 9. Curator

Phase 1 零模型调用，Phase 2 起只读或可写的复核 agent，报告落 `.curator/`。

判定顺序：Phase 1（到期就扫描）→ Phase 2（间隔到了 → 空闲够久 → 没有任何 agent 在跑）。首次安装只记下时间，不立即跑。状态在 `.curator/state.json`。

- `curatorEnabled`：总开关；
- `curatorDryRun`：Phase 2 只出报告（默认 true）；
- `curatorIntervalHours`：两次 LLM 复盘的最小间隔（默认 168）；
- `curatorMinIdleMinutes`：先空闲多久（默认 120）；
- `curatorIgnoreActivity`：忽略「有会话在跑」，仅测试；
- `curatorManage`：`plugin` 只管 agent 创建/已纳管，`all` 才碰全部。

最后活跃时间持久化在 `state.json`，冷启动不把「现在」当活跃；没有活跃会话时空闲门槛自动收到 15 分钟。

Phase 2 的 fork 同样只拿 `skill_manage`，报告由父侧从子会话的 `assistant/message` 落盘，父侧再做基础校验（空报告判 invalid、自动纠正一次）。DSH 每个 agent 都自带 durable session，所以收尾三步全做：`dispose` → `archiveSession` → 删会话目录。必须给 `agentOptions: {provider, model}`（否则 persona 前缀渲染 `{{model}}` 失败）；判断跑完要读日志里的 `turn/end`，不能等 `agent/status`；`ctx.timeout` 需要 `timer` 服务，插件没注入就用普通 `setTimeout`。

## 10. 面板与路由

Host 挂两条同源路由：

| 路由 | 方法 | 内容 |
|---|---|---|
| `/skill-manage/catalog` | GET | 目录 + pending + 最近 ledger + 预算 + 已归档 + 最近报告 |
| `/skill-manage/action` | POST | 审批/保护/归档/恢复/预览/巡检/复盘/撤销 |
| `/skill-manage/config` | GET/POST | 读插件行当前配置；POST 经 `configEditor.edit()` 写回 profile 并重载插件 |

写路由要求自定义头 `x-skill-manage: 1` + same-origin：跨站表单发不出该头，跨站 fetch 会触发本服务不批准的 CORS 预检。第三方包不能声明 Remote 命名空间，所以「宿主侧开路由 + 客户端 fetch」是两半都能持有的一条通道。读路由只读；写路由每一条都复用工具侧的同一套保护规则。

目录口径是「每个根会话所用预设的层链 ∪ 全局层」，按名字去重、预设层优先。`snapshot()` 的 `scope` 必须是被承认的 `ScopeKey`：用 `agentPresets.acquireScope(presetId)` 取；传 `agent.ctx` 会静默退回全局层，只剩内置技能。

Client 注册 `sidebar.panellist`（只给图标）与 `main`（key 与图标 id 同名，点开即切换）。同一个 `SettingsView` 还注册到 `plugins.bundle.config`（`key` = 包名 `dsh-skill-curator`），这样设置区落在插件管理器里本插件的页面上，和 DSH 里其它插件一致；面板里的「设置」只是同一份表单的捷径。面板的写操作走同一个 POST。

## 11. 模块划分

| 模块 | 内容 |
|---|---|
| `index.js` | 工具面、守卫、钩子、面板动作、配置 schema |
| `lib/bundles.js` | `listBundles` / `countFilesBelow` / `listFilesBelow` / `readSummary` / `summaryLine` |
| `lib/paths.js` | `projectSkillsRoot`（最近的 `.git` 祖先下的 `.dsh/skills`） |
| `lib/catalog.js` | `reconcileUsage` / `snapshotMergedSkills` / `catalogPayload` / `readOnlySkills` / `serveCatalog` / preset scope 句柄 |
| `lib/skills.js` | frontmatter 解析/渲染、lint、查重、根选择 |
| `lib/fsatomic.js` | `createFile` / `replaceFile` / `withWriteLock` |
| `lib/review.js` | 会话日志读取、seed 构造、蒸馏降级、审查提示词、完成判定 |
| `lib/distill.js` | 信号蒸馏 |
| `lib/curator.js` | 后台 agent pass、定时器、usage 统计 |
| `lib/usage.js` / `usagefile.js` | 计数、归因、闲置、插件的 `.usage.json` |
| `lib/lifecycle.js` | 软归档 / 恢复 / 生命周期计划 |
| `lib/ledger.js` | 单条账本与回滚 |
| `lib/backup.js` | 快照与整库恢复 |
| `lib/pending.js` | 分级暂存、patch 重放与 compare-and-swap |
| `lib/budget.js` | 每日 token 熔断 |
| `lib/recall.js` / `regression.js` | 召回诊断、回归提示 |
| `lib/seed-probe.js` | 启动探针 |
| `lib/review-result.js` | 审查结果解析与重试提示 |

## 配置项全表

| 键 | 默认 | 说明 |
|---|---|---|
| `skillsDir` | `''` | 用户级技能根；空 = `$DSH_HOME/skills` |
| `guidance` | `true` | 注入「什么时候该写技能」的引导 |
| `creationNudgeInterval` | `15` | 每 N 次工具调用审查一次；0 = 关 |
| `reviewEnabled` | `true` | 会话审查总开关 |
| `reviewDryRun` | `false` | 只出报告、不改技能 |
| `reviewCooldownMinutes` | `30` | 同一会话两次审查的冷却 |
| `reviewMaxWritesPerSkill` | `2` | 单次审查里同一技能最多改几次 |
| `reviewInput` | `auto` | `auto` / `seed` / `distill` |
| `reviewDistillMaxChars` | `20000` | 蒸馏输入上限 |
| `reviewDistillAboveTokens` | `120000` | auto 模式下超过它就改蒸馏 |
| `reviewSeed` | `true` | 允许 seed；false + auto 时改走蒸馏 |
| `reviewSeedMaxEvents` | `0` | 0 = 不按事件数截断 |
| `reviewSeedMaxInputTokens` | `800000` | 父会话真实 prompt token 预算 |
| `reviewSeedAttempts` | `3` | seed 构造/挂载失败的最大尝试 |
| `reviewSeedRetryDelayMs` | `500` | 重试间隔 |
| `reviewDegrade` | `true` | seed 不可用时蒸馏/有界转录 |
| `reviewDegradeMaxMessages` | `24` | 最后兜底的最近消息条数 |
| `reviewWaitMs` | `120000` | 首轮等待上限；超时转后台观察 |
| `auxProvider` / `auxModel` | `''` | 后台维护共用模型；空 = 跟随会话模型 |
| `reviewProvider` / `reviewModel` | `''` | 只给会话审查，覆盖 aux |
| `curatorProvider` / `curatorModel` | `''` | 只给 curator，覆盖 aux |
| `dailyTokenBudget` | `2000000` | 审查 + curator 的 UTC 日 token 上限；0 = 不限 |
| `reviewStaging` | `true` | 用户手写技能与改变形状的编辑先进 pending |
| `reviewStageUseCount` | `8` | 达到它算高频，只挡后台 delete/archive；`0` = 关掉 |
| `curatorEnabled` | `true` | 空闲时自动跑库维护 |
| `curatorDryRun` | `true` | Phase 2 只出报告 |
| `curatorIntervalHours` | `168` | 两次 LLM 复盘的间隔 |
| `curatorMinIdleMinutes` | `120` | 先空闲多久 |
| `curatorIgnoreActivity` | `false` | 忽略「有会话在跑」，仅测试 |
| `curatorBackupKeep` | `5` | curator 快照保留数 |
| `curatorManage` | `plugin` | `plugin` 只管受管来源；`all` 才碰全部 |
| `autoManageSkills` | `false` | 自动纳管可写根里无 `origin` 的既有技能 |
| `userOwnedSkills` | `[]` | 永不自动纳管的技能名 |
| `curatorLifecycle` | `true` | Phase 1 生命周期巡检 |
| `lifecycleIntervalHours` | `24` | Phase 1 间隔 |
| `staleAfterDays` | `14` | 多久没动标 stale |
| `archiveAfterDays` | `30` | 多久没动移入 `.archive/` |
| `archiveGraceDays` | `7` | 新技能保护期 |
| `ledger` | `true` | 每次写入记账本 |
| `ledgerMaxBytes` | `5000000` | 账本上限；0 = 不裁 |
| `seedSelfTest` | `false` | 启动 20 秒后跑 seed 探针（调试用） |

## 与 hermes-agent 的差异

| | hermes-agent | 本插件 |
|---|---|---|
| 落盘位置 | `~/.hermes/skills/<category>/<name>/` | `~/.dsh/skills/<name>/`（可切项目根） |
| 动作集 | create / patch / edit / delete / write_file / remove_file | 同名，`edit` 叫 `rewrite` |
| 创建触发（第一层） | 系统提示词里常驻的时机 | 同名，`systemPrompt.context`，可关 |
| 创建触发（第二层） | 工具迭代达到 `skills.creation_nudge_interval` 后 turn 收尾 fork | 同形态；默认 15 |
| 审查输入 | fork 是父 agent 副本，warm cache 全量重放 | `createAgent` seed 继承结构化事件前缀，无缓存前缀 |
| 审查工具面 | dispatch 白名单 | `tools.restrict` 只放行 `skill_manage` |
| 写入前置 | 服务端强制 read-before-write | `show` 标记 + patch/rewrite/覆盖/删除硬拒绝 |
| 完成证据 | 成功工具动作摘要 | 真实动作或 surveyed `NO_CHANGE`，否则 invalid 并重试 |
| 创建触发（第三层） | Curator 168 小时 + 2 小时空闲 | 同形态、同默认值 |
| 写入治理 | `write_approval` 暂存审批 | 分级暂存：用户手写、整篇重写、删文件、改触发词进 pending；已纳管技能的普通 patch 直接落盘 |
| 生命周期 | Curator 定时归档 + pin | 零 token Phase 1 + `.archive/` + pin/lock；Phase 2 默认只报告 |
| 变更撤销 | 每次变更进 ledger | 同形态 + 内容寻址 blob + `rollback entry=<id>` |
| 中途可见 | 下一条消息带增量 note | 每次 `agent/pre-step` 重算后整份替换 catalog |

DSH 比 hermes 省事的地方：目录以 user message 形式注入，本来就不在 system prompt 里，所以改了立刻可见，不用等 compaction。第二层也被拆开了：hermes 的 fork 在 turn 尾同步判 due，本插件在 `agent/turn-stopping` 同步判 due、后台异步跑。

## 测试覆盖

`npm test` 跑四套，全部隔离在临时目录：

| 套件 | 覆盖 | 用例 |
|---|---|---|
| `test/selftest.mjs` | 原语：frontmatter、lint、账本、快照、预算、蒸馏、归因 | 205 |
| `test/smoke.mjs` | 真实 `apply()` 后的工具面、面板路由、审查触发 | 116 |
| `test/seedpass.mjs` | 种子 fork 的调用契约与探针 | 24 |
| `test/panel.mjs` | 面板渲染分支 | 10 |

回归清单（节选）：

| 场景 | 期望 |
|---|---|
| patch 删掉 `name` / `description` | 拒绝，不落盘 |
| patch 匹配 0 处 / 3 处 | 拒绝并说明 |
| `write_file` 传 `../../x` 或绝对路径 | 拒绝 |
| patch 的 `new_string` 含 `$&` / `$1` | 原样落盘 |
| 外部改过文件后再 patch | 拒绝，要求重读 |
| 两个写入并发 | 严格串行 |
| 回滚到 keep 窗口外的旧快照 | 成功，且该快照不被 prune |
| 快照保留池 | `curator-` / `rollback-` 各算各的 keep |
| adopt / unadopt | 进入/退出自动管理 |
| 后台调 unlock / unpin / adopt | 硬拒绝 |
| 账本上限 | 裁最旧条目并清理孤立 blob / trash |
| 审查工具面 | seeded 与降级都只保留 `skill_manage` |
| 审查超时 | sidecar 从 `running` 覆写成 `finished` / `timed-out` |
| 分级审批 | 用户手写与改变形状的编辑进 pending，live 不动；已纳管技能的普通 patch 直接落盘 |
| 审批重放 | 同一技能两条提案按顺序批准都落地；乱序批准点名先批哪条 |
| 审批 CAS | 等待期间被改过、无法重放时批准被拒；patch 锚点仍唯一则重放 |
| clean / friction | 加载后编辑记 friction；turn 收尾未编辑记 clean |
| 高 churn | `patch ≥ 10 && use ≤ 2` 进 `status` 点名 |

## 调试

- 会话审查：`.curator/session-review-*.md`、同名 `.md.json` sidecar、`.curator/SESSION-REVIEWS.md` 索引。
- seed 失败：`.curator/seed-errors.log`（如有）与 `seedSelfTest` 写出的 `.curator/seed-selftest.json`。
- 预算：`.curator/budget.json`。
- curator：`.curator/state.json`、`report-*.md`、`INDEX.md`、`backups/curator-*`。
- 面板空白：先看 `test/panel.mjs` 是否覆盖了该分支，再看浏览器 console 的模块加载错误；Client 半不重启 Host 也能刷新验证（同一 checkout 跑着 `pnpm run dev:web` 时热更）。
