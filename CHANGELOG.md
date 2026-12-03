# Changelog

## 未发布

- 截图约定对齐社区目录站：`screenshots.json` 移到**仓库根目录**并改成字符串数组（目录站只认这个位置和形状）；删掉与 0.9.x 设置界面不符的旧设置截图，等重截后再加回数组。
- `docs/MAINTAINING.md` 的本地联调示例去掉本机绝对路径。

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
