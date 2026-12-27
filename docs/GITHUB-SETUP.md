# GitHub 仓库设置

首次发布时按这里填，之后改设置也回来看这份。代码里已经带的部分（CI、LICENSE、CHANGELOG、issue 模板）不需要再操作。

## 1. 创建仓库

- 名称：`dsh-search-jump`
- 可见性：Public
- **不要**勾选 README / .gitignore / LICENSE（本地已有）

## 2. 仓库描述（About）

```
把 DeepSeek 网页版的搜索搬进 DeepSeek Harness：跨会话全文搜索，点结果直接滚到命中轮次并高亮那一句
```

## 3. Topics（影响被搜到的概率）

```
dsh-plugin
deepseek-harness
deepseek
full-text-search
session-search
chat-history
electron
cordis
```

## 4. 网站 / 社交预览

- Website 可留空，或填团队主页
- Social preview 建议用一张 1280×640 图：左边「搜索框 + 命中列表」，右边「已跳到第 69 轮并高亮」

## 5. 分支保护（可选，团队协作再开）

- 保护 `main`：要求 PR、要求 CI 通过（`.github/workflows/ci.yml` 已有 4 个检查）

## 6. Release

- Tag：`v0.7.8`（当前最新；历史 tag 依次为 `v0.7.7`、`v0.7.6`、`v0.7.5`、`v0.7.4`）
- 标题：`v0.7.8 — 适配 DSH 0.4.0-rc.1（engines.dsh 放宽到 0.4.x）`
- 正文直接粘 `CHANGELOG.md` 里对应小节的条目

## 7. 发布到 npm

必须先有**能发布的凭据**（账号开了发版 2FA 时，普通网页登录令牌不行）：

```powershell
# 方式一：Granular token（勾 Bypass 2FA + Read and write）
npm publish --access public --registry=https://registry.npmjs.org `
  "--//registry.npmjs.org/:_authToken=<令牌>"

# 方式二：已登录且允许直接发布时
npm publish --access public --registry=https://registry.npmjs.org
```

完整流程（含索引、CDN 刷新、报错对照）见 [RELEASING.md](RELEASING.md)。

包名 `dsh-search-jump` 若被占用，改 `package.json` 的 `name`（例如加团队前缀 `@xzhk/dsh-search-jump`，需先在 npm 建 scope）后再发。

发版前本地必过：

```powershell
node scripts/check.mjs          # 533 项
node scripts/prepack-check.mjs  # 清单与契约
node scripts/check-dsh-contract.mjs  # 需要本机装有 DSH
```
