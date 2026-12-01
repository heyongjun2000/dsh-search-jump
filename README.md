# dsh-search-jump

DSH Web 客户端的**跨会话全文搜索 + 点击结果跳到会话对应轮次**插件（v0.3.0，零构建）。

- 左侧栏「搜索跳转」入口，打开占满主栏的搜索页；
- **默认按时间序**：会话按最近活动时间（`updatedAt`）倒序，组内命中按事件时间升序；
- 每个会话最多 5 条命中（`perSession`，可调 1–10），结果按会话分组；
- **滑到底自动加载下一页**（`IntersectionObserver` + 不透明 `cursor`），底部有「正在加载…」「没有更多了」「加载失败：重试」「继续搜索」四种状态；
- 保留 `sort=relevance` 的相关度模式（v0.2 行为：`searchSessions` 候选顺序、每会话多条命中）；
- 范围 `dialog` / `title` / `all`；点击对话命中后打开会话并跳到对应轮次，失败给可点击重试提示。

## 文件

| 文件 | 作用 |
|---|---|
| [package.json](package.json) | 插件清单：`version 0.3.0`、`dsh.bundle.patch`、`dsh.client`、ESM 入口与 `engines` |
| [cordis.patch.yml](cordis.patch.yml) | bundle 层补丁：向 profile 插入 `id: search-jump` 一行 |
| [lib/index.js](lib/index.js) | Host：`/search-jump/api/*`、时间序分页/cursor、相关度回归、scope/perSession、标题与轮次、跨站防护 |
| [client.js](client.js) | 浏览器半边：侧栏行 + `main` 整页 + `shell.overlay` 失败提示；scope 切换、分组无限滚动、跳转算法 |
| [locale/zh.json](locale/zh.json)、[locale/en.json](locale/en.json) | 插件管理器 `meta` + 面板/提示/分页文案的 `ui` 中英词条 |
| [scripts/check.mjs](scripts/check.mjs) | 自检：时间序分页/cursor、空页、分组、AbortController、相关度回归、跳转/重试 |
| [scripts/prepack-check.mjs](scripts/prepack-check.mjs) | 发布前清单检查 |
| [docs/PUBLISH.md](docs/PUBLISH.md) | 发布与维护指南 |
| [CHANGELOG.md](CHANGELOG.md) / [LICENSE](LICENSE) | 变更记录与 MIT 许可证 |
| [README.md](README.md) | 本文件 |

## 安装

> 本包已以软链接方式装进 profile；改文件后刷新页面即可生效，**不要重启进程**。下面只给首次安装用。

1. 把整个 `dsh-search-jump/` 目录放到稳定路径。
2. 用插件管理器安装本地目录：

   ```text
   plugin_manager install_bundle
     target: <绝对路径>\dsh-search-jump
   ```

   等价 CLI：

   ```powershell
   dsh plugin --profile desktop add "<绝对路径>\dsh-search-jump"
   ```

3. 确认 profile 的 `cordis.patch.yml` 出现：

   ```yaml
   - insert:
       - id: search-jump
         name: dsh-search-jump
   ```

4. 确认 `@deepseek-ai/dsh-session-query-sqlite` 已挂载（当前 `desktop` profile 已启用，`openAt: first-search`）。
5. 等待插件管理器热加载或刷新页面。左侧栏出现「搜索跳转」即成功。

## 使用

1. 点侧栏「搜索跳转」。
2. 选择范围：
   - **对话**：只搜用户/助手消息（FTS5 token/短语匹配）；
   - **标题**：只按标题包含匹配，不查 FTS 正文；
   - **全部**：对话 + `tool/*` 事件。
3. 输入关键词，回车或点「搜索」（250ms 防抖）。
4. 结果按会话分组；点对话命中会打开会话并跳到对应轮次，标题命中只打开会话。
5. 结果底部：
   - 向下滚动时 sentinel 进入视野 → 自动加载下一页；
   - 加载中显示「正在加载…」；
   - 没有更多显示「没有更多了」；
   - 失败显示「加载失败：…」+「重试」；
   - 连续 3 个空页后自动续拉暂停，显示「继续搜索」按钮（避免无限请求）。
6. 切换范围或改关键词会立即取消在途请求并清空列表；分页请求使用 `AbortController`。

## 接口

Host 只注册**同源 GET**，客户端从渲染进程 `fetch` 相对路径（桌面宿主会 403 非渲染进程的请求）。

### `GET /search-jump/api/search`

| 参数 | 默认 | 说明 |
|---|---|---|
| `q` | 空 | 查询词，trim 后截到 200 字符；空串直接返回空结果 |
| `scope` | `dialog` | `dialog` / `title` / `all`；非法值回退 `dialog` |
| `sort` | `time` | `time` / `relevance`；非法值回退 `time` |
| `perSession` | `5` | 每个会话最多命中数，夹在 1–10 |
| `pageSize` | `8` | `sort=time` 每页**会话分组**数，夹在 1–20 |
| `scanLimit` | `40` | `sort=time` 单次请求最多扫描的会话数，夹在 1–200 |
| `cursor` | 空 | 上一页返回的不透明字符串；仅 `sort=time` 使用 |
| `limit` | `30` | `sort=relevance` 的结果条目数上限，夹在 1–50 |

成功响应（`sort=time` 第一页）：

```json
{
  "ok": true,
  "query": "关键词",
  "scope": "dialog",
  "sort": "time",
  "limit": 30,
  "pageSize": 8,
  "scanLimit": 40,
  "perSession": 5,
  "total": 2,
  "groups": [
    {
      "sessionId": "session-a",
      "title": "会话 A",
      "cwd": "C:\\…",
      "bestRank": 0,
      "bestTime": 1760000000200,
      "updatedAt": 1760000000200,
      "hits": [
        {
          "sessionId": "session-a",
          "title": "会话 A",
          "eventSeq": 5,
          "turn": 1,
          "role": "user",
          "snippet": "……命中片段……",
          "time": 1760000000000
        },
        {
          "sessionId": "session-a",
          "title": "会话 A",
          "eventSeq": 42,
          "turn": 3,
          "role": "assistant",
          "snippet": "……另一段命中……",
          "time": 1760000001000
        }
      ]
    }
  ],
  "hits": [ /* 与 groups[].hits 相同的扁平数组 */ ],
  "nextCursor": "eyJ2IjoxLCJzaWciOi…",
  "hasMore": true,
  "scanned": 2,
  "cursorReset": false
}
```

下一页把 `nextCursor` 原样放进 `cursor`：

```json
{
  "ok": true,
  "query": "关键词",
  "scope": "dialog",
  "sort": "time",
  "pageSize": 8,
  "scanLimit": 40,
  "perSession": 5,
  "total": 1,
  "groups": [ /* 更旧的会话 */ ],
  "hits": [ /* 扁平命中 */ ],
  "nextCursor": null,
  "hasMore": false,
  "scanned": 3,
  "cursorReset": false
}
```

`sort=time` 的语义：

- `pageSize` 数的是**会话组**，不是命中条数；`total` 是本页命中条数。
- 会话按 `updatedAt` 倒序；组内命中按事件 `time` 升序（同时间按 `seq`）。
- `updatedAt` 取会话的 `sessionListMetadata.lastPromptAt`（live 投影优先，冷会话读 projection cache），与 sidebar 会话列表口径一致；都没有时退回 `header.createdAt`。
- 单次最多扫描 `scanLimit` 个会话；如果扫完 40 个仍无命中，返回 `groups: []`、`hasMore: true` 和新的 `nextCursor`，客户端自动续拉。
- `hasMore:false` / `nextCursor:null` 表示到底。

`sort=relevance`（v0.2 回归）：

- 使用 `searchSessions` 候选顺序（最佳命中相关度），每会话 `perSession` 条，`limit` 控制结果条目数；
- `nextCursor:null`、`hasMore:false`，不做游标分页；
- 组内按 `turn` 升序（与 v0.2 相同）。

失败（HTTP 仍为 200，避免客户端把逻辑错误当网络错误）：

```json
{ "ok": false, "error": { "message": "…", "code": "SESSION_QUERY_…" } }
```

### cursor 失效与重置

`cursor` 是 base64url 编码的不透明 JSON，包含查询签名与“最后扫描到的会话”位置，客户端**不要解析**。

- `q` / `scope` / `sort` / `perSession` / `pageSize` 任一变化 → 服务端忽略 cursor，从头返回第一页，并置 `cursorReset: true`；客户端会用它替换当前列表。
- cursor 格式错误 / 超长 → 同上。
- 最后扫描的会话被删除 → 按 cursor 里的 `lastUpdatedAt` 找第一条更旧的会话继续，不报错、不重复。
- 新会话插入到 cursor 之前，或某个未扫描会话刚产生新活动并移动到 cursor 之前 → 本次分页会跳过它，直到用户重新搜索；这是有意的“快照式分页”，避免重复组头。
- 同一 `updatedAt` 的会话按 `id` 升序打破平局；极端的同时间删改仍可能跳过一条，重新搜索即可。

### `GET /search-jump/api/health`

```json
{
  "ok": true,
  "service": "dsh-search-jump",
  "version": "0.3.0",
  "sessionQuery": true,
  "scopes": ["dialog", "title", "all"],
  "sorts": ["time", "relevance"],
  "defaultSort": "time",
  "defaultPageSize": 8,
  "defaultScanLimit": 40,
  "defaultPerSession": 5
}
```

## 实现要点

- **时间序（默认）**：`sessionQuery.listSessions()` 拿全量 header → 用 `sessions`/`sessionProjections`/`sessionProjectionCache` 计算 `updatedAt` → 按 `updatedAt` 倒序 → cursor 定位 → 每批 4 个会话调 `searchEvents` → 凑够 `pageSize` 个组或扫到 `scanLimit` 为止。
- **相关度**：`searchSessions` 候选，再逐会话 `searchEvents`；逻辑与 v0.2 一致。
- **标题范围**：时间序下按 slice 批量 `readTitleSnapshots` 做包含匹配，不查 FTS；相关度下仍走 v0.2 的 `listSessions` + 标题匹配。
- **标题/轮次**：标题与 `turn/start` 序列各缓存 5 分钟；组内命中补 `turn` 后按时间或轮次排序。
- **无限滚动**：客户端在结果底部放 sentinel，`IntersectionObserver` 的 `root` 是面板自己的滚动容器；新页按 `sessionId` 合并到已有组，命中去重，不重复组头。
- **取消**：`AbortController` tracker 在新搜索/换 scope/清空/卸载时 abort 旧请求；过期响应按 `seq` 丢弃。
- **零构建**：`client.js` 是 `__ModuleLoader__.load({ id, factory(require) {...} })` 外壳，React 用 `require('react')`。

## 向后兼容

- 顶层 `hits` 仍保留，字段名不变；旧客户端可忽略新增的 `groups` / `nextCursor` / `hasMore`。
- 不传 `sort` 时默认 `time`（新行为）；显式 `sort=relevance` 保持 v0.2 的候选顺序与 `groups`/`hits` 结构。
- 不传 `perSession` 时默认 5（v0.2 为 3）；显式 `perSession=3` 可复现旧值。
- `limit` 继续服务相关度模式；时间序用 `pageSize`。
- `health` 原有字段保留，新增 `sorts` / `defaultSort` / `defaultPageSize` / `defaultScanLimit`。

## 已知限制 / 待实测

1. **DOM 契约依赖 DSH 版本**：`[data-chat-turn]`、`[data-conversation-scroll]`、`[data-conversation-session]` 是 0.2.2-rc.5 的渲染实现细节；升级后若改名，跳转会失败。
2. **分页是快照式的**：cursor 不绑定会话列表代际；新会话/新活动移动到 cursor 之前会被跳过，重新搜索即可。会话删除有 `lastUpdatedAt` 回退，但同时间删改仍可能漏一条。
3. **`updatedAt` 依赖投影服务**：live 读 `sessionProjections`，冷会话读 `sessionProjectionCache`；两者都不可用时退回 `header.createdAt`，时间序会退化为创建时间序。
4. **空页可能慢**：`scanLimit=40` 的空页要扫 40 个会话（每批 4 个 `searchEvents`）；客户端最多自动续拉 3 次，再等用户点「继续搜索」。
5. **`searchEvents` 逐会话调用有成本**：结果页会话越多越慢；相关度模式还会先做 `searchSessions`。
6. **FTS token 匹配**：`unicode61` 不匹配任意子串（例如 `AI` 不匹配 `BRAID`）；中文按 token 匹配。
7. **只搜当前模型表层**：`surface: current`；被编辑/替换掉的旧消息（shadowed）和纯日志事件不会命中。
8. **标题命中不跳转**：标题没有对话轮次，`turn: 0`，点击只打开会话。
9. **跨站围栏不是用户授权**：`rejectCrossSite` 只拒绝 `Sec-Fetch-Site: cross-site` 与 Origin/Host 不一致；同用户的其他本机进程仍可访问 loopback 路由。
10. **UI 文案仍是内置中文**：`locale/*.json` 已补齐 `meta` 与 `ui` 中英词条，但 v0.3 客户端尚未接入 `locale` 服务。
11. **未提供插件图标**：`plugin_manager` 使用默认 artwork。
12. **v0.3 尚未在真实宿主实测**：v0.2 已实测；本次时间序、cursor、自动续拉与合并需要 lead 在桌面端复验。

## Roadmap

- 客户端接入 `@deepseek-ai/dsh-client-locale`，让 `locale/ui` 真正切换中英；
- 把 cursor 绑定到会话列表代际，进一步减少快照式分页的漏项；
- 搜索结果按 workspace 分组、过滤已归档；
- 并行度/缓存优化空页扫描；
- E2E：真实 DSH 会话里断言时间序分页、自动续拉与跳转；
- 路由鉴权围栏与请求大小限制。

## 自检

```powershell
cd dsh-search-jump
node scripts/check.mjs
node scripts/prepack-check.mjs
```

当前结果：`check.mjs` **177 项通过，0 项失败**；`prepack-check.mjs` **全部检查通过**（纯本地假 ctx / 假 DOM，无网络、无真实 DSH）。

> 环境禁止 Node 子进程用管道捕获 stdio（`spawnSync` 会 EPERM），因此 `check.mjs` 用等价物：Host 走动态 `import()`（ESM 解析），Client 走 `vm.Script`（只解析不执行）。单独 `node --check lib/index.js` 与 `node --check client.js` 也都通过。
