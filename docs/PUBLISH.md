# 发布与维护指南

这份文档写给"要把它放到 GitHub 上、以后持续更新"的人。全部命令在仓库根目录执行。

发布主体：新中互联网科技团队（新中互科） · 新中信息技术 业务线；对外产品品牌：新中智能软件。

## 一次性准备

### 1. 在 GitHub 建一个空仓库

打开 <https://github.com/new>：

- **Repository name**：`dsh-search-jump`
- **Visibility**：Public（或 Private，都行）
- **不要**勾选 "Add a README file"、".gitignore"、"license" —— 本地已经都有了

### 2. 关联远端并推送

把 `<你的用户名>` 换成 GitHub 用户名：

```bash
git remote add origin https://github.com/<你的用户名>/dsh-search-jump.git
git branch -M main
git push -u origin main
```

首次推送会要求登录。推荐用 **Personal Access Token**（GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens，权限给 `Contents: Read and write`），用户名填 GitHub 用户名、密码填这个 token。

如果本机装了 GitHub CLI，也可以：

```bash
gh repo create dsh-search-jump --public --source=. --remote=origin --push
```

## 日常发布流程

```bash
# 1. 改代码
# 2. 本地自检（必须全绿）
node --check lib/index.js
node --check client.js
node scripts/check.mjs
node scripts/prepack-check.mjs

# 3. 升版本 + 写 CHANGELOG
npm version patch   # 或 minor / major；会打 tag
# 手动把 CHANGELOG.md 的 [Unreleased] 改成这次的新版本号

# 4. 推送代码和标签
git push --follow-tags
```

GitHub Actions 会在每次 push / PR 上跑一遍：

- `node --check lib/index.js`、`node --check client.js`
- `node scripts/check.mjs`（自检用例）
- `node scripts/prepack-check.mjs`（发布前清单）

矩阵覆盖 Node 22 与 24。

## 发布到 npm（可选）

不发布 npm 也能用：别人可以 `dsh plugin add <仓库地址>` 或用本地目录安装。

要发布的话：

```bash
npm login                     # 需要 npm 账号
npm publish --access public   # 包名 dsh-search-jump 未被占用时
```

包内**没有任何运行时依赖**，所以发布前不需要构建步骤；`prepack-check.mjs` 负责挡住清单错误。

## 安装方式（写给使用者）

```bash
# 从 npm
dsh plugin --profile desktop add dsh-search-jump

# 从 GitHub（无需发布 npm）
dsh plugin --profile desktop add github:heyongjun2000/dsh-search-jump

# 从本地目录
dsh plugin --profile desktop add "C:\path\to\dsh-search-jump"
```

装完**重启 DSH**，左侧栏出现「搜索跳转」。

## DSH 升级时的兼容性维护

1. 看 DSH 发版说明里的 `docs/upgrade-guide/`，确认这三处有没有变：
   - `ctx.sessionQuery.searchSessions` / `searchEvents` 的签名，尤其 `searchEvents` 的 `limit` 上限（默认 100）与 `nextCursor` 语义（v0.4 的会话命中 LRU 会按会话拼整份列表）
   - `sidebar.panellist` 与 `main` 插槽的注册方式
   - 会话 DOM 的 `data-chat-turn`、`data-conversation-scroll` 标记
   - 轮次轨道（TurnNavigator）的 `button[data-index]` 与 `aria-label`（「跳转到第 N 轮 / 加载并跳转到第 N 轮」）—— 跳转快路径依赖它，改名会自动回退慢路径但会变慢
2. 改 `package.json` 的 `engines.dsh` 范围
3. 在对应 DSH 版本上跑一遍：搜索能出结果、点击能跳到命中轮次
4. 升 patch 版本、发版

`engines.dsh` 的作用：装到不兼容的 DSH 上会**被拒绝加载**，而不是装上去崩溃。
