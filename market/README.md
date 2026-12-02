# 插件市场索引

这个目录是 DSH 插件市场的索引源（格式 1），用户可以把它加到「插件 → 发现 → 添加索引源」里。

推荐地址（jsDelivr CDN，稳定）：

```text
https://gcore.jsdelivr.net/gh/heyongjun2000/dsh-search-jump@main/market/index.json
```

备用地址（jsDelivr Fastly / GitHub 加速代理 / 直连）：

```text
https://fastly.jsdelivr.net/gh/heyongjun2000/dsh-search-jump@main/market/index.json
https://gh-proxy.com/https://raw.githubusercontent.com/heyongjun2000/dsh-search-jump/main/market/index.json
https://raw.githubusercontent.com/heyongjun2000/dsh-search-jump/main/market/index.json
```

## 发布新版本时要改什么

`index.json` 里每个插件的 `versions[]` 需要新增一条：

```json
{
  "version": "0.7.6",
  "publishTimestamp": 1796210144,
  "source": { "type": "git", "url": "https://github.com/heyongjun2000/dsh-search-jump", "commit": "<40 位 commit SHA>" },
  "engines": { "dsh": ">=0.2.0" }
}
```

要点：

- `publishTimestamp` 是 **Unix 秒**（不是毫秒）
- `commit` 必须是 **小写 40 位 SHA**，且该提交里包含插件包
- 版本会按 SemVer 自动降序排列，不用手动排序
- 想发到 npm 就把 `source` 换成 `{ "type": "npm" }`，安装 spec 会变成 `name@version`

## 本地校验

```powershell
# 需要 semver
node validate.mjs market/index.json https://raw.githubusercontent.com/heyongjun2000/dsh-search-jump/main/market/index.json  # 校验只看内容，与取回地址无关
```

验不过会报出 JSON 路径与违反的规则，例如 `$.plugins[0].versions[0].commit must be a lowercase 40-hex-digit commit SHA`。

## 发布流程（每次发版照做）

1. 改 `package.json` 版本 → 跑 `node scripts/check.mjs` 与 `node scripts/prepack-check.mjs`
2. 发布到 npm（本机 `~/.npmrc` 指向 npmmirror，所以必须显式指定官方 registry）：

   ```powershell
   npm publish --access public --registry=https://registry.npmjs.org
   ```

   首次发布后等 1–3 分钟，`0.0.0-stage` 占位版本会变成正式版本：
   `npm view dsh-search-jump version --registry=https://registry.npmjs.org`

3. 在 `index.json` 的 `versions[]` 顶部加一条 `{ "type": "npm" }` 的新版本
4. 用官方校验器复验（见下）
5. 提交并推送
6. **刷新 CDN 缓存**（否则 `@main` 地址最长 12 小时仍返回旧内容）：

   ```powershell
   curl.exe "https://purge.jsdelivr.net/gh/heyongjun2000/dsh-search-jump@main/market/index.json"
   ```

   purge 返回 200 不代表立刻生效，jsDelivr 对分支引用最长缓存 12 小时。
   需要立即生效时，可临时用 commit 固定地址验证：
   `https://gcore.jsdelivr.net/gh/heyongjun2000/dsh-search-jump@<commit>/market/index.json`

## 2FA 与令牌

npm 账号开了 2FA 后，发布需要**绕过 2FA 的 Granular Token**：

- 在 https://www.npmjs.com/settings/~/tokens 新建 Granular Access Token
- **必须勾选 `Bypass two-factor authentication (2FA)`**
- Permissions 选 `Read and write (publish and stage)`

不勾这一项会得到 403：`requires two-factor authentication or granular access token with bypass 2fa enabled`。
