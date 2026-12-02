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
