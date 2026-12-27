# 发版手册

改代码之后怎么发到 npm、怎么更新插件市场索引、踩过的坑。照着做即可，不依赖任何对话记录。

## 0. 环境前提

| 项 | 说明 |
|---|---|
| Node | ≥ 22 |
| npm registry | 本机 `~/.npmrc` 通常指向 `https://registry.npmmirror.com`（装包快）|
| **发布必须显式指定官方源** | 否则 `npm publish` 推到镜像站，必然失败 |
| git 的 SSL 后端 | 本机 `git` 默认 schannel 在受限环境取不到凭据，需 `-c http.sslBackend=openssl` |
| 代理 | **git 不读 Windows 系统代理**，需要时显式传 `-c http.proxy=...` |

## 1. 改版本号并本地验证

```powershell
cd <仓库>\dsh-search-jump

# 同步 package.json / lib/index.js(PLUGIN_VERSION) / scripts/check.mjs 里的版本号
node scripts/check.mjs           # 533 项自检
node scripts/prepack-check.mjs   # 发布前清单
node scripts/check-dsh-contract.mjs   # 依赖 DOM 契约（需本机装 DSH）
```

三条全绿再往下。

## 2. 发布到 npm

npm 账号开了 2FA 后，普通登录令牌**不能发布**，必须用绕过 2FA 的令牌：

1. https://www.npmjs.com/settings/~/tokens → **Generate New Token**
2. 类型 **Granular Access Token**
3. **必须勾选 `Bypass two-factor authentication (2FA)`**
4. Permissions 选 `Read and write (publish and stage)`
5. 复制令牌（只显示一次）

发布：

```powershell
npm publish --access public --registry=https://registry.npmjs.org `
  "--//registry.npmjs.org/:_authToken=<令牌>"
```

验证（首次发布会先出现 `0.0.0-stage` 占位，1–3 分钟后变正式版）：

```powershell
npm view dsh-search-jump version --registry=https://registry.npmjs.org
```

镜像同步检查（国内用户实际会从镜像装）：

```powershell
curl.exe https://registry.npmmirror.com/dsh-search-jump
```

## 3. 更新插件市场索引

编辑 `market/index.json`，在 `versions` 里加一条：

```json
{
  "version": "0.7.6",
  "publishTimestamp": 1796210144,
  "source": { "type": "npm" },
  "engines": { "dsh": ">=0.2.2-rc.1 <0.4.0-0" }
}
```

- `publishTimestamp` 是 **Unix 秒**
- `engines.dsh` 必须与 `package.json` 一致
- 若该版本还没发到 npm，也可临时用 `{ "type": "git", "url": "...", "commit": "<40 位 sha>" }`

用官方校验器复验（`market-index-src/` 里是从 DSH 安装包抽出的真校验器）：

```powershell
cd <工作区>\market-index-src
node validate.mjs "<仓库>\market\index.json" "https://gcore.jsdelivr.net/gh/heyongjun2000/dsh-search-jump@main/market/index.json"
```

## 4. 提交并推送

```powershell
git add -A
git commit -m "release: 0.7.6"
git -c http.sslBackend=openssl `
    -c http.proxy=http://127.0.0.1:7897 -c https.proxy=http://127.0.0.1:7897 `
    push origin main
```

代理那两行只有在需要翻墙时加；本机能直连 GitHub 就省掉。

## 5. 刷新索引 CDN（重要）

索引默认地址走 jsDelivr 分支缓存：

```text
https://gcore.jsdelivr.net/gh/heyongjun2000/dsh-search-jump@main/market/index.json
```

推送后必须刷新，否则最长 **12 小时**仍返回旧内容：

```powershell
curl.exe "https://purge.jsdelivr.net/gh/heyongjun2000/dsh-search-jump@main/market/index.json"
```

purge 返回 200 **不代表立即可见**。需要马上确认内容正确时，用 commit 固定地址：

```text
https://gcore.jsdelivr.net/gh/heyongjun2000/dsh-search-jump@<commit>/market/index.json
```

## 6. 发完之后验证三件事

1. `npm view dsh-search-jump version` 是新版本
2. `npx npm@11 stage list` 显示没有待批准的暂存版本
3. 用干净的 profile 或另一台机器，在 **插件 → 安装插件** 里填 `dsh-search-jump` 能装上

## 7. 报错对照表

| 报错 | 原因 | 处理 |
|---|---|---|
| `403 ... two-factor authentication or granular access token with bypass 2fa enabled` | 令牌没勾 Bypass 2FA | 重新生成令牌并勾选 |
| `403 Forbidden PUT ...` 且 registry 是镜像站 | 发布走了镜像 | 加 `--registry=https://registry.npmjs.org` |
| `schannel: AcquireCredentialsHandle failed` | git 用 schannel 且受限 | 加 `-c http.sslBackend=openssl` |
| `Failed to connect to github.com:443` | 代理没传给 git | 加 `-c http.proxy=... -c https.proxy=...` |
| `EPERM ... npm-cache` | npm 缓存目录不可写 | 加 `--cache "<仓库>\.npm-cache"` |
| `npx` 下载 npm@11 时 EPERM | 同上 | `npx --cache "<仓库>\.npm-cache" --yes npm@11 ...` |
| 索引取不到（`raw.githubusercontent` 超时） | 国内直连被拦 | 用 jsDelivr 地址，或用 commit 固定地址 |

## 8. 版本兼容范围

`package.json` 的 `engines.dsh` 决定 DSH 插件管理器是否允许安装。
当前为 `>=0.2.2-rc.1 <0.5.0-0`（0.7.6 起放宽到 0.3.x，0.7.8 起放宽到 0.4.x）；0.7.7 修复了 DSH 0.3.0-rc.4 的投影读取，0.7.8 适配 DSH 0.4.0-rc.1 的版本门。DSH 大版本升级后需要放宽上限并重发，否则用户会被判不兼容。
