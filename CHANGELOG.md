# Changelog

## 0.10.2

- 放开 DSH 0.3 的兼容声明：`engines.dsh` 与 `dsh.compatibility.dsh` 在原来的 `<0.3.0-0` 上界之外补一段 `>=0.3.0-rc.1 <0.4.0-0`，0.2.x 全系照旧。此前在 0.3.0-rc.1 上会被判 `incompatible-version` 整包跳过。核查过用法面：`ctx.tools`、`ctx.systemPrompt`、`ctx.webServer`、`sidebar.panellist` / `main` / `plugins.bundle.config` 槽位与 `window.__ModuleLoader__.load` 客户端契约在 0.3.0-rc.1 都还在，破的是声明不是代码。
- README 的版本要求同步为「0.2.x 全系，以及 0.3.0-rc.1 起的 0.3.x」。
- 回归：0.3.0-rc.1 实机装载后 `fiberPhase=active`，`skill_manage status` 正常出用量报告；自带四套测试全绿。
- 修复暂存队列的同毫秒排序：列表原来只按 `at`（毫秒精度）倒序，同一轮后台审查里的两条提案会撞上同一毫秒，排序退化成目录列举顺序——Windows 与 ext4 给出的顺序不同，`pendingHead` 可能把较旧那条当成「最新」，第二条提案就链在错误的父级上。现在 id 里带同毫秒内的严格递增序号，排序按 id 的时间戳段比较，平手再用 id 定序，队列顺序与文件系统无关。
- 回归测试补：两条 `at` 完全相同的记录，按新→旧写入文件后仍按写入顺序读出；把排序改回只比 `at` 时该用例失败（负对照）。

## 0.10.1

- 待审记录带 `dependsOn`：后一条提案写明它是叠在哪一条上写的。批准失败时分三种说法——前一条还在队列 → 「先批它」；前一条已不在队列（被拒，或落地后文件又被改过）→ 「这条提案没有落点，重新跑审查」；没有该字段的旧记录走原兜底。此前第二种情况会误报「文件变了」，而文件其实没变。
- 面板待审条目显示「依赖 <短 id>」，前置已不在队列时该标签变警示色「前置 <id> 已不在」——批准之前就能看出顺序和断链。
- 回归测试补：拒绝前一条后批准后一条的措辞与不落盘、`dependsOn` 入队、面板依赖标签。

## 0.10.0

待审批链路的两处确定性缺陷，都是「一条前台可见、另一条静默丢功能」的类型：

- 修复「批准一条，同一技能的下一条就批不了」：暂存记录除了 before/after，`patch` 现在另存 `{old_string, new_string, replace_all}`。批准时前态已不在，只要锚点在最新文本里仍唯一就把 patch 重放到当前内容上（账本 decision 记 `approved (rebased)`）；锚点消失或变得不唯一仍然拒绝，不猜。同一文件的后一条提案以第一条的 `after` 作为 `before` 入队，所以按顺序批准必然落地，乱序批准会点名「先批哪一条」。
- 分级审批从「是否高频」改成「改动形状」：已纳管技能（`agent-chat` / `adopted` 等）的普通 `patch` 直接落盘，靠账本单条 Undo 兜底；只有整篇 `rewrite`、`remove_file`、以及改 `name` / `description` / `when_to_use` 的 `patch` 才进 pending。用户手写/导入技能照旧全量进 pending。高频（`use_count ≥ reviewStageUseCount`）不再逐条拦审批，只保留 delete/archive 的人类决策，回退到干净的 `user` / `agent` 两态，没有新增状态或徽标。
- 修复 `reviewStageUseCount: 0` 被静默回退成 `8`：现在 `0` 是有效值，等于关掉高频保护。
- 面板的待审条目按新分级显示「用户手写 / 改触发词 / 整篇·删文件」，旧的 `high-use` 记录原样显示而不是被重新贴标签。
- 截图约定对齐社区目录站：`screenshots.json` 移到**仓库根目录**并改成字符串数组（目录站只认这个位置和形状）；删掉与 0.9.x 设置界面不符的旧设置截图，等重截后再加回数组。
- `docs/MAINTAINING.md` 的本地联调示例去掉本机绝对路径。
- 回归测试覆盖：同技能两条提案连续批准、锚点歧义拒绝、乱序批准点名、已纳管高频技能吃 patch 但拒 rewrite、改触发词的 patch 进待审、阈值 `0` 生效。

## 0.9.2

- 设置表单里显示今日后台用量（`今日后台用量: 123,456 / 2,000,000 · 3 pass`），和 `dailyTokenBudget` 那一栏在同一处，不用回面板顶上看。数据由 `/skill-manage/config` 的 GET 一并返回，读的是 `.curator/budget.json` 同一份账。
- 首次由 GitHub Actions + npm trusted publishing 发布：`v0.9.2` tag 触发 `publish.yml`，不再用长期 token。

## 0.9.1

- 修复改名后侧栏面板不出现：`client.js` 的模块 id 改为包名 `dsh-skill-curator`。DSH 按包名索引客户端模块，旧 id `dsh-skill-manage` 与安装包名不一致，面板注册被丢弃。
- 设置页接回原生位置：向 `plugins.bundle.config` 槽位注册本插件页的设置区（`key` 用包名，与人设卡、kb-layers 同一套做法）。DSH 不会给第三方行自动渲染 `Config` 表单，能力页要插件自己挂。
- 技能面板右上角「设置」保留为同一份表单的捷径，通过 `/skill-manage/config` 读当前行配置、写回 `configEditor`；保存后插件自动重载。两处是同一份 profile 配置：保存只提交本次改动过的字段，避免一处把另一处刚存的改动覆盖掉；窗口重新获得焦点时无未保存改动就重新读取。
- 插件页头加「设置」按钮（`plugins.detail.actions`）：README 文档由宿主固定画在配置区之前，`plugins.bundle.config` 没有能越过它的位置参数，因此用一个按钮一键跳到表单。
- README 加面板截图（`assets/screenshots/`，根目录 `screenshots.json` 列路径）。
- README 移除维护者发版说明，迁到 `docs/MAINTAINING.md`；新增 `THIRD_PARTY_NOTICES.md`，注明 hermes-agent（MIT）的参考关系与许可。
- 面板内部槽位 id 仍是 `skill-manage`，与 Host 路由、插件行 id 保持兼容。

## 0.9.0 — 首个公开发布

首个以 `dsh-skill-curator` 名义发布的版本（npm 上 `dsh-skill-manage` 已被其他项目占用；插件行 id 仍是 `dsh-skill-manage`，已安装 profile 的配置不受影响）。

**与内部 0.8.x 相比的行为变化**

- `autoManageSkills` 默认改为 `false`：新装插件不再自动接管可写根里没有 `origin` 的既有技能；要用 hermes 式自动纳管，在插件设置里显式打开。
- `userOwnedSkills` 默认改为空列表，不再内置任何私人技能名。
- `seedSelfTest` 默认关闭（`true` 时才在启动 20 秒后跑探针）。
- 新增 `Config` schema：常用项（审查开关、触发间隔、辅助模型、每日预算、分级审批、自动纳管、curator）出现在插件设置表单里，高级项保留为隐藏字段。
- `engines.node` 提高到 `>=22.15.0`（`zlib.zstdDecompressSync` 的最低版本），补 `engines.dsh` 与带预发布分支的兼容范围。
- 面板 locale 缺失时回落英文，不再回落中文。
- 测试迁到 `test/` 并加 `npm test`；仓库补 LICENSE、.gitignore、PNG 图标与 trusted publishing workflow。
- README 拆成用户向说明 + `docs/ARCHITECTURE.md`。

## 0.9

- 修正 usage 归属：seed 继承的父会话 usage 不再计入后台审查（`sumUsageEvents(afterSeq)`），日熔断不再被一次长会话打爆。
- `clean_uses` 改为 turn 收尾结算，`agent/disposed` 只作兜底。
- 后台自动 patch 不再重置闲置天数；从没加载过的技能会到期归档。
- `list` / `create` 不再为只读层名字做全量 I/O。
- 面板补：已归档 + 恢复、正文预览、高 churn 徽标、巡检 / 复盘入口、最近一次审查报告。
- frontmatter 读取支持 `>-` / `|` 等块标量。
- 拆出 `lib/bundles.js`、`lib/paths.js`、`lib/catalog.js`。

## 0.8

- 会话审查输入按信号蒸馏：用户原话、工具名与参数、报错、结论、末轮成功调用；长会话不再全量重放。
- 辅助模型路由（`aux*` / `review*` / `curator*`）与每日 token 熔断。
- `clean_uses` / `friction_uses` / `friction_since_auto_patch` 归因；自动编辑后 ≥2 次摩擦报 regression。
- 分级暂存审批：用户手写/高频技能的后台改动进 `.curator/pending/`。
- 项目级分流：审查员带 `projectRoot`，按「跨项目通用 / 只对本仓库成立」选根。
- 召回诊断与目录税；Skill 与 Memory 的边界写进提示词与 lint。
- Web 控制台。

## 0.7

- seeded 与降级路径一律 `tools.restrict({ allow: ['skill_manage'] })`。
- 会话审查加冷却（30 分钟）与单技能写入上限（2 次）。
- 单条账本回滚 `rollback entry=<id>`，内容寻址 blob + trash。
- 来源分层 `pin` / `lock` / `adopt` / `unadopt` 与 `.archive/` 软归档。
- 报告 sidecar 开跑写 `running`、settle 覆写；超时不再静默消失。

## 0.6

- 带种子的 fork：继承父会话事件前缀、`session/end-seed`、`inheritedEventCount`。

## 0.5

- 审查完成判定：真实技能动作或 surveyed `NO_CHANGE`；无效首轮自动纠正一次。
- read-before-write：patch/rewrite/覆盖/删除前必须 `show`。

## 0.4

- 后台审查改用 `createAgent` seed，而不是全量消息重放。

## 0.3

- 会话沉淀审查：工具调用计数 + `agent/turn-stopping` 后 fork。

## 0.2

- 写入车道、内容比对、`createFile` 硬链接发布。
- 工具 `parameters` 改为完整 JSON Schema。
- `rewrite` 逐行保留未建模的 frontmatter 字段。

## 0.1

- `skill_manage` 工具与写入引导上下文。
