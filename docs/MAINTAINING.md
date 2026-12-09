# 维护与发版

本文写给仓库维护者。用户向说明在 [README](../README.md)，实现细节在 [ARCHITECTURE](ARCHITECTURE.md)。

## 目录

| 路径 | 内容 |
|---|---|
| `index.js` | Host 入口：工具、钩子、路由、`Config` |
| `client.js` | Web 面板入口：`window.__ModuleLoader__.load({ id: '<包名>' })` |
| `lib/` | 纯逻辑模块 |
| `cordis.patch.yml` | 插入 profile 的插件行 |
| `test/` | 四套隔离测试 |
| `docs/` | 架构与维护文档 |
| `assets/screenshots/` | 面板截图（`screenshots.json` 引用） |

## 测试

```bash
npm install --no-save @deepseek-ai/schemastery@3   # 只在没有本地 node_modules 时需要
npm test
```

四套合计 401 项，全部在临时目录运行，不碰 `~/.dsh/skills`。改了 `client.js` 也要跑 `test/panel.mjs`。

## 两个命名约束（改名前必读）

1. **`client.js` 的 module id 必须是 npm 包名。** DSH 按包名索引客户端模块；写成旧名时 Host 工具与路由都正常，但侧栏图标会静默消失。
2. **设置区要自己挂到 `plugins.bundle.config`。** DSH 不会给第三方行自动渲染 `Config` 表单：`Config` 只负责激活时校验，通用表单只覆盖 `.volatile()` 字段，而本插件所有字段都需要重载才生效。原生位置是 `ctx.slots.inject('plugins.bundle.config')` + `register({ name:'plugins.bundle.config', key: '<npm 包名>' })`（人设卡、kb-layers 都是这么做的，`key` 用包名，不是行 id）。表单读写走 `client.js` → `/skill-manage/config` → Host 的 `configEditor.edit()`；改行 id 时同步那一段条目解析即可。技能面板里的「设置」是同一份表单的捷径。

包名本身可以与行 id 不同（本仓库：包名 `dsh-skill-curator`、行 id `dsh-skill-manage`），但上面两处各自要对上。

## 版本与发布

1. 改 `package.json` 的 `version`，在 `CHANGELOG.md` 顶部加一节。
2. `npm test`，再 `npm pack --dry-run` 确认产物含 `index.js`、`client.js`、`lib`、`cordis.patch.yml`、`locale`、`icon.svg`、`icon.png`、`LICENSE`、`THIRD_PARTY_NOTICES.md`、`docs`。
3. 提交并推送 `main`。
4. 打 tag 并推送：`git tag v0.10.1 && git push origin v0.10.1`。
5. `.github/workflows/publish.yml` 用 npm trusted publishing（OIDC）发版。

**首次配置 trusted publishing**（只能网页 2FA，npm token 会被 403 拒绝）：npm 包 → Settings → Trusted Publisher → GitHub Actions，填 owner `charles-fin-leo-mc`、repo `dsh-skill-curator`、workflow 文件名 `publish.yml`，并勾 **Allow npm publish**。配置后 2 天内要完成一次成功发布，否则配置过期。

**手动发版兜底**：本机 `npm publish --access public`。若遇到 `EOTP`，用带 `bypass 2FA` 的 granular token 写进临时 npmrc，发布后立即删除；不要把 token 提交进仓库。

**不要给已经发布过的版本补推同名 tag**：workflow 会因版本已存在而失败。文档类改动想刷新 npm 页面时，发一个 patch 版本。

### 推送与发布链路的坑

- **`github.com:443` 整段不可达时，`api.github.com` 往往还通**。git 的 push 走 `github.com`，会直接失败；此时可用 Git Data API 完成同样的推送：`POST /git/blobs` → `POST /git/trees`（带 `base_tree`）→ `POST /git/commits` → `PATCH /git/refs/heads/main`，创建 `refs/tags/<tag>` 引用同样会触发 `publish.yml`。先 `GET /actions/runs/<id>/jobs` 看清 Publish 步骤有没有跑，再决定是重推还是换版本号。
- **用 API 建 blob 时不要读工作区文件**。仓库是 `* text=auto eol=lf`，Windows 工作区可能是 CRLF，而 API 不做提交时归一化，CRLF 会被原样提交：本地 `git add` 的版本与 API 建出来的版本 tree 不同，发布产物也会带 CRLF。字节来源应是 `git cat-file -p <rev>:<path>`。
- **提交对象可以用 API 元数据在本地复现**：同样的 tree / parent / 作者 / 时间戳 / 消息，`git hash-object -t commit -w` 出来的哈希应与远端一致；对不上就说明有字节差（常见是消息末尾换行或时区被补成 `+0000`），此时不要强推，先找出差异。这样 `git push` 不可用时也能让本地克隆与远端保持同一提交图。
- **发布后确认三件事**：`dist-tags.latest` 是新版本、tarball 真能下载（新版本会先 404 几十秒到几分钟，不是失败）、在一个干净目录里 `npm install <包>@<版本>` 真装一次并跑一条行为用例。


## 截图

`assets/screenshots/` 放 1–8 张 PNG/JPG/WebP，**仓库根目录**的 `screenshots.json` 写相对路径数组（目录站只认根目录这个文件，且只认字符串数组，不要包成对象）：

```json
[
  "assets/screenshots/01-overview.png",
  "assets/screenshots/02-pending.png"
]
```

awesome-dsh-plugin 等目录从 GitHub 仓库读取截图；换图只推仓库，不必重新提 PR。npm 页面用的是发布时的 README 快照，想让 npm 也显示新截图需要再发一版。

## 本地联调

```bash
# profile 指向本地目录
# dependencies: "dsh-skill-curator": "link:/path/to/dsh-skill-curator"
pnpm install --dir "$env:USERPROFILE/.dsh/profiles/desktop"
```

改 Host 代码后要重载插件（禁用/启用或重装）；只改 `client.js` 刷新页面即可。验证发布版时改用 `"dsh-skill-curator": "0.9.1"` 并重装，别把 link 和 npm 版本混在一起排查。
