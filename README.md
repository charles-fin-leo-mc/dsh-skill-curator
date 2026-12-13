# dsh-skill-curator

> 让 Agent 自己创建、修补和维护技能 —— 给 DeepSeek Harness 补上 `hermes-agent` 那套 agent-managed skills。

DSH 已经有技能的发现、监听和热更新，缺的是「谁来写、写坏了怎么撤、写多了怎么收」。本插件补的正是这一层：模型手里的 `skill_manage` 工具、turn 收尾的会话沉淀审查、后台 curator、来源分层、软归档、单条撤销，以及一个能看见并干预这一切的侧栏面板。

**English:** Agent-managed skills for DeepSeek Harness: a `skill_manage` tool, session-review forks, a zero-token lifecycle curator, provenance tiers, soft archive, per-entry rollback, and a sidebar panel. Background passes spend tokens by default; see [Cost](#成本与开关) before installing.

---

## 成本与开关（装之前先看这一节）

这个插件默认会**在后台起 agent**：每累计 15 次工具调用，turn 收尾时派生一个只拿 `skill_manage` 的审查 fork；空闲时 curator 还会按周做一次库维护。它们**真实消耗 token**，默认跟随当前会话模型。

默认值（`cordis.patch.yml` 与插件设置页同步）：

| 配置 | 默认 | 含义 |
|---|---|---|
| `reviewEnabled` | `true` | 会话审查总开关 |
| `creationNudgeInterval` | `15` | 每 N 次工具调用触发一次；`0` = 不自动触发 |
| `reviewDryRun` | `false` | `true` = 只出报告、不改技能 |
| `auxProvider` / `auxModel` | 空 | 后台用哪个模型；**留空 = 跟随当前会话模型** |
| `dailyTokenBudget` | `2000000` | 审查 + curator 共用的每日 token 上限（UTC 日切），`0` = 不限 |

省钱的三个动作，任选：

1. 在插件管理器里打开本插件的设置页（技能面板右上角「设置」是同一份表单的捷径），把 `auxModel` 填成便宜的小模型（如 `provider/model` 或分两个键）；
2. 把 `reviewDryRun` 打开，先只收报告；
3. 直接 `reviewEnabled: false`，只用面板手动巡检 / 复盘。

`dailyTokenBudget` 是硬熔断：pass 启动前检查，settle 后按实际 `input + cacheRead + cacheWrite + output` 记账，超了当天不再起重试。状态在 `.curator/budget.json`，面板顶部也会显示今日用量。

## 安装

DSH 的插件安装接受 npm 包名、Git 地址、tarball 和本地路径。

```
# npm（大陆网络建议，市场收录也读 npm 源）
plugin_manager install_bundle  target: dsh-skill-curator

# GitHub 直装（仓库无需构建，入口文件都在版本库里）
plugin_manager install_bundle  target: github:charles-fin-leo-mc/dsh-skill-curator
```

要求 **Node ≥ 22.15**（会话日志用 `zlib.zstdDecompressSync` 读取，之前的版本没有这个 API）与 **DSH ≥ 0.2.0-rc.2**（0.2.x 全系，以及 0.3.0-rc.1 起的 0.3.x）。

装完即生效：Host 半负责工具、审查、维护与路由，Client 半是左侧栏的「技能」面板。面板刷新页面即可；Host 改动需要重载插件。

## 它补了什么

| DSH 已有 | 本插件补的 |
|---|---|
| `dsh-skill-filesystem` 扫描 `~/.dsh/skills` 与 `<repo>/.dsh/skills` | `skill_manage` 工具：create / patch / rewrite / delete / write_file / remove_file / list |
| `dsh-tool-skill` 每步重算目录 | 写入前体检：描述长度、正文体积、事故日志残留、绝对路径 |
| `skill` 工具按名读取 | 按适用域选根：用户级 vs 项目级 |
| 无 | 会话沉淀审查：工具调用计数 → turn 收尾 fork → 蒸馏/继承 → 写入或给报告 |
| 无 | 来源分层、`pin` / `lock` / `adopt`、`.archive/` 软归档、账本单条回滚 |
| 无 | 侧栏面板：目录、待审、账本、归档恢复、正文预览、巡检/复盘 |

落盘就是唯一真相：插件不注册运行时技能，重启不改变任何行为。

## 面板

![技能面板：当前生效的目录、来源标记与最近一次审查](assets/screenshots/01-overview.png)

左侧栏多一个「技能」图标，点开是当前生效的目录（名字 / 描述 / 来源 / 路径），带搜索、刷新、待审变更、最近账本与今日后台 token 用量。展开一行能看到加载 / 修补 / 干净 / 摩擦次数、最近使用时间，以及 `pinned` / `locked` / `stale` / `已纳管` / `Agent 创建` / `用户` / `只读` 标记，并直接操作：

Pin / Unpin · Lock / Unlock · Adopt / Unadopt · Archive / Restore · 预览 · Approve / Reject · Undo

另外还有：**已归档区**（带恢复）、**正文预览**（整份 `SKILL.md` + 附属文件清单）、**高 churn 徽标**、顶部 **巡检**（零模型调用的生命周期 dry-run）与 **复盘**（只读 curator pass），以及可展开的**最近一次审查报告**。

只有落在 `~/.dsh/skills` 或 `<repo>/.dsh/skills` 的技能可写；内置 / 运行时 / 预设层显示「只读」。

**设置在哪：** 插件管理器 → `dsh-skill-curator` 页里的设置区（和其它插件一样的位置），或技能面板右上角「设置」，两处是同一份表单、同一份 profile 配置，不是两份副本。

插件页里 README 文档由宿主固定画在配置区前面（`plugins.bundle.config` 没有能越过它的位置参数），所以页头多了一个「设置」按钮，点一下直接跳到表单。

- 保存时只提交**这次改动过的字段**，所以你在 A 处改了 X、在 B 处改了 Y，两边都不会互相覆盖；
- 切回另一处（窗口重新获得焦点）会自动重新读取，不用手动刷新；
- 同一个字段在两处都改过，就是「后保存的赢」——Host 侧没有版本号，只能如此。
- 能改：审查开关、触发间隔、辅助模型、每日 token 上限、分级审批、自动纳管、curator 等。改完点「保存」，插件会自动重载，不需要编辑 `cordis.patch.yml`。

## 动作

| action | 关键参数 | 说明 |
|---|---|---|
| `create` | `name` `description` `content` `when_to_use` `category` `scope` | 新建；同名已存在会拒绝，提示改用 patch/rewrite |
| `patch` | `name` `old_string` `new_string` `replace_all` | 定向改；匹配 0 次或多于 1 次都报错，不猜 |
| `rewrite` | `name` `content` `description` | 换整段正文，保留原描述与未建模的 frontmatter 字段 |
| `delete` | `name` `scope` | 删整个技能目录 |
| `write_file` | `name` `file_path` `file_content` | 写 `references/` 之类的附属文件 |
| `remove_file` | `name` `file_path` | 删附属文件 |
| `list` | `review` | 装了哪些、项目里有哪些；`review: true` 附带确定性维护报告 |
| `show` | `name` `file_path` | 读整份 `SKILL.md`（末尾列出附属文件），或读一个附属文件 |
| `status` | `scope` | 用量 / 闲置 / churn / pin-lock / 归档 / 快照 / 最近变更 |
| `curate` | `dry_run` `scope` | 起一个只拿 `skill_manage` 的后台复核 agent，报告落 `.curator/` |
| `maintain` | `dry_run` `scope` | 零模型调用的巡检：标 stale、把到期技能移进 `.archive/` |
| `rollback` | `snapshot` / `entry` | 恢复整库快照，或按账本 id 精确撤销单次改动 |
| `pin` / `unpin` | `name` | 防删除、防归档，但允许 patch |
| `lock` / `unlock` | `name` | 冻结一切工具改动，直到显式 unlock |
| `archive` / `restore` | `name` | 移入 / 移出 `.archive/` |
| `adopt` | `name` | 把用户所有/外部技能交给 agent 维护（`adopted`「已纳管」） |
| `unadopt` | `name` | 收回维护权，写成显式 `user` |

## 默认行为与安全边界

**不接管你已有的技能。** `autoManageSkills` 默认 `false`：可写根里没有 `origin` 的技能保持外部/只读，必须从面板显式「纳管」，或自己把开关打开，才会被当作 Agent 创建并进入自动归档范围。`userOwnedSkills` 默认空列表，可额外点名永远不纳管的技能。

**审查员只有 `skill_manage`。** 无论 seeded 还是降级路径，后台 fork 一律 `tools.restrict({ allow: ['skill_manage'] })`。它读不到你的 shell、文件写删和网络。

**写前必须读过。** `patch` / `rewrite` / 覆盖或删除附属文件，必须在本轮先用 `show` 读过精确目标；完成后只认「成功的技能动作」或「调查后明确 `RESULT: NO_CHANGE`」。

**会改变技能形状的改动进待审。** `reviewStaging: true` 时，后台改「用户手写/导入」的技能只写 `.curator/pending/`，live 文件不动，等面板 Approve / Reject；已纳管技能的普通 `patch` 直接落盘（账本可单条撤销），只有整篇 `rewrite`、`remove_file`、以及改 `name` / `description` / `when_to_use` 的 `patch` 才排队等批准。删除/归档对用户手写或高频技能直接拒绝，必须由人来做。

**每次写入可撤销。** 账本 `.curator/ledger/ledger.jsonl` 记 `actor / action / skill / before-after sha256`，文本进内容寻址 blob；`rollback entry=<id>` 只撤销那一条。整库状态另有快照。

**归档不是删除。** 闲置技能 `rename` 进 `.archive/`，一步 `restore` 取回；`pin` / `lock` / 保护期内的新技能不会被自动归档。

**一次性探针默认关闭。** `seedSelfTest` 打开时，启动 20 秒后会扫最新会话并挂载/删除一个 fork，仅供调试 seed 路径。

## 常用配置

全部配置项、默认值与内部阈值见 [docs/ARCHITECTURE.md](https://github.com/charles-fin-leo-mc/dsh-skill-curator/blob/main/docs/ARCHITECTURE.md#配置项全表)；插件设置页（插件管理器里本插件页 / 技能面板「设置」）暴露最常用的这些：

| 配置 | 默认 | 说明 |
|---|---|---|
| `guidance` | `true` | 注入「什么时候该写技能」的引导上下文 |
| `reviewEnabled` | `true` | 会话审查总开关 |
| `reviewDryRun` | `false` | 只出报告、不改技能 |
| `creationNudgeInterval` | `15` | 触发间隔；`0` = 关自动触发 |
| `reviewInput` | `auto` | `auto` / `seed` / `distill` |
| `auxProvider` / `auxModel` | 空 | 后台模型；空 = 跟随会话模型 |
| `dailyTokenBudget` | `2000000` | 每日 token 上限；`0` = 不限 |
| `reviewStaging` | `true` | 用户手写技能、整篇重写/删文件/改触发词的改动先进待审 |
| `autoManageSkills` | `false` | 是否自动纳管无 `origin` 的既有技能 |
| `curatorEnabled` | `true` | 空闲时自动巡检 / 复盘 |
| `curatorDryRun` | `true` | LLM 复盘只报告 |
| `curatorIntervalHours` | `168` | 两次 LLM 复盘的最小间隔 |
| `curatorMinIdleMinutes` | `120` | 先空闲多久才动手 |

## 已知限制

- 条件激活只做到「项目根分流 + `disable-model-invocation`」；按文件类型或工具集在目录层隐藏技能需要上游 `skills` provider 支持过滤，插件不伪造。
- 写入串行只在**进程内**；两个 DSH 进程同时改同一个技能库仍可能互相覆盖。
- 单层目录：`<root>/<name>/SKILL.md`。根下平铺的 `.md`、`~/.agents/skills`、`<repo>/.agents/skills` 里的技能会出现在目录里，但本工具改不动。
- frontmatter 读取器覆盖常用 YAML 子集：普通标量、引号、块标量 `|` / `>`。流式集合、锚点、复杂嵌套按 `NOT LOADED` 上报，不猜。
- 审批是**分级**的，不是全量：Agent 自建且低频的技能仍直接落盘，靠账本兜底。
- 目前只在 Windows + desktop profile 做过实机验证；macOS / Linux 与纯 `web` / `headless` profile 欢迎反馈。
- 插件深度耦合 DSH 内部服务（会话日志、`createAgent`、`agentPresets`、`tools.restrict`、`webServer`）。DSH 大版本升级后可能需要跟进。

## 开发与测试

```bash
npm install --no-save @deepseek-ai/schemastery@3   # 仅本地跑测试需要
npm test
```

四套测试全部隔离在临时目录，不碰 `~/.dsh/skills`：

| 套件 | 覆盖 | 用例 |
|---|---|---|
| `test/selftest.mjs` | 写入原语、frontmatter、账本、快照、预算、蒸馏、归因 | 205 |
| `test/smoke.mjs` | 真实 `apply()` 后的工具面、面板路由、审查触发 | 116 |
| `test/seedpass.mjs` | 种子 fork 的调用契约与探针 | 24 |
| `test/panel.mjs` | 面板渲染分支（归档 / 徽标 / 报告 / 预览） | 10 |

合计 **355/355**。改了 `lib/` 或 `index.js` 至少跑 `npm test`；面板问题通常只表现为「空白」，`test/panel.mjs` 就是为这个盲区加的。发布与维护流程见 [docs/MAINTAINING.md](https://github.com/charles-fin-leo-mc/dsh-skill-curator/blob/main/docs/MAINTAINING.md)。

## 与 hermes-agent 的关系

动作集与三层触发（guidance / creation nudge / curator）参考了 Nous Research 的 [hermes-agent](https://github.com/NousResearch/hermes-agent)（MIT），但这是面向 DSH 的独立实现：落盘位置、审查输入、工具面、审批模型和账本都按 DSH 的机制重做。逐项差异见 [docs/ARCHITECTURE.md](https://github.com/charles-fin-leo-mc/dsh-skill-curator/blob/main/docs/ARCHITECTURE.md#与-hermes-agent-的差异)。

本插件与 Nous Research 没有隶属或背书关系；“Hermes”只用于说明行为参考来源。hermes-agent 的 MIT 许可与版权声明收录在 [THIRD_PARTY_NOTICES.md](https://github.com/charles-fin-leo-mc/dsh-skill-curator/blob/main/THIRD_PARTY_NOTICES.md)。

## 许可

MIT © 2026 山岚。第三方许可见 [THIRD_PARTY_NOTICES.md](https://github.com/charles-fin-leo-mc/dsh-skill-curator/blob/main/THIRD_PARTY_NOTICES.md)。
