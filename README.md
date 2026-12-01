# dsh-search-jump

DSH Web 客户端的**跨会话全文搜索 + 点击结果跳到会话对应轮次**插件（v0.2.0，零构建）。

- 左侧栏「搜索跳转」入口，打开占满主栏的搜索页；
- 支持三种范围：**对话**（`user/message` + `assistant/message`）、**标题**（只匹配会话标题）、**全部**（对话 + 工具事件）；
- 每个会话最多保留 `perSession` 条命中（默认 3，可被接口参数覆盖），按会话分组展示，组内按轮次升序；
- 点击对话命中：关闭面板 → 打开会话 → 自适应轮询历史分页直到目标轮次出现 → 居中滚动并高亮 2 秒；
- 跳转失败时给出**可点击重试**的提示（面板内 banner + `shell.overlay` 浮层，不弹 `window.alert`）。

## 文件

| 文件 | 作用 |
|---|---|
| [package.json](package.json) | 插件清单：`version 0.2.0`、`dsh.bundle.patch`、`dsh.client`、ESM 入口与 `engines` |
| [cordis.patch.yml](cordis.patch.yml) | bundle 层补丁：向 profile 插入 `id: search-jump` 一行 |
| [lib/index.js](lib/index.js) | Host 半边：`/search-jump/api/*` 路由、`searchSessions` + `searchEvents` 多命中、scope、perSession、标题/轮次 |
| [client.js](client.js) | 浏览器半边：侧栏行 + `main` 整页 + `shell.overlay` 失败提示；scope 控件、分组列表、跳转算法 |
| [locale/zh.json](locale/zh.json)、[locale/en.json](locale/en.json) | 插件管理器 `meta` + 面板/提示文案的 `ui` 中英词条 |
| [scripts/check.mjs](scripts/check.mjs) | 自检：清单字段、两入口语法、Host 路由、多命中/scope/perSession、Client 跳转/重试 |
| [scripts/prepack-check.mjs](scripts/prepack-check.mjs) | 发布前清单检查（字段、必需文件、关键契约、语法） |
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
3. 输入关键词，回车或点「搜索」（250ms 防抖）。切换范围会立即重新搜索。
4. 结果按会话分组：
   - 组头是会话标题和命中条数；
   - 组内按 `turn` 升序；
   - 每条显示角色、`第 N 轮`、时间、命中片段（命中词高亮）。
5. 点对话命中：会话打开并定位到对应轮次，目标行高亮 2 秒。
6. 标题命中显示「标题命中」，点击只打开会话、不跳转（标题没有对话轮次）。
7. 跳转超过 15 秒未成功时，面板内与页面底部出现失败提示，点「重试」会重新打开目标会话并再跳一次。

## 接口

Host 只注册**同源 GET**，客户端从渲染进程 `fetch` 相对路径（桌面宿主会 403 非渲染进程的请求）。

### `GET /search-jump/api/search`

| 参数 | 默认 | 说明 |
|---|---|---|
| `q` | 空 | 查询词，trim 后截到 200 字符；空串直接返回空结果 |
| `limit` | `30` | **结果条目数**上限，夹在 1–50 |
| `perSession` | `3` | 每个会话最多保留的命中数，夹在 1–10 |
| `scope` | `dialog` | `dialog` / `title` / `all`；非法值回退 `dialog` |

成功响应（v0.2 新增 `groups`，并保留扁平 `hits` 以兼容旧客户端）：

```json
{
  "ok": true,
  "query": "关键词",
  "scope": "dialog",
  "limit": 30,
  "perSession": 3,
  "total": 2,
  "groups": [
    {
      "sessionId": "session-a",
      "title": "会话 A",
      "cwd": "C:\\…",
      "bestRank": 0,
      "bestTime": 1760000000000,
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
```

排序规则：

- **整体顺序 = `searchSessions` 的候选顺序（最佳命中相关度）**，用 `bestRank` 标明；标题范围用 `listSessions()` 的最近更新时间倒序。
- **组内顺序 = `turn` 升序**（同轮再按 `eventSeq` 升序）。
- `limit` 是扁平 `hits` 的总条目数；最后一组可能只保留部分命中，但不会拆散会话分组。

`scope=title` 的命中：`role: "title"`、`turn: 0`、`eventSeq` 取标题事件的 seq、`snippet` 是标题文本；`perSession` 对它没有意义（每个会话最多一条）。

`scope=all` 包含的事件类型（`tool/*` 全量）：

```text
user/message, assistant/message,
tool/call, tool/result, tool/ptc-dispatch, tool/ptc-dispatch-start
```

所有范围都附加 `{ kind: 'surface', values: ['current'] }`，只搜当前模型表层。

失败（HTTP 仍为 200，避免客户端把逻辑错误当网络错误）：

```json
{ "ok": false, "error": { "message": "…", "code": "SESSION_QUERY_…" } }
```

### `GET /search-jump/api/health`

```json
{
  "ok": true,
  "service": "dsh-search-jump",
  "version": "0.2.0",
  "sessionQuery": true,
  "scopes": ["dialog", "title", "all"],
  "defaultPerSession": 3
}
```

## 实现要点

- **A1 多命中**：先 `searchSessions({ query, eventFilters, limit: candidateLimit })` 拿候选会话（候选数按 `limit + 8` 与 `limit/perSession + 8` 取大并封顶 100），再按 4 个一批调用 `searchEvents({ sessionId, query, filters, limit: perSession })`；每个会话保留最多 `perSession` 条，凑够 `limit` 条即停止。单会话失败只跳过该组。
- **A2 范围**：`dialog`/`all` 走 FTS + 类型过滤器；`title` 走 `listSessions()` + `readTitleSnapshots()` 的包含匹配，按 50 个会话分块读取，凑够 `limit` 即停止。
- **标题/轮次**：标题带 5 分钟缓存；轮次由 `listEvents(sessionId)` 的 `turn/start` seq 数组二分计算，同样缓存 5 分钟。
- **A3 跳转**：DOM 契约是 `[data-conversation-scroll]`、`[data-chat-turn="<轮次>"]`，并用 `[data-conversation-session]` 校验目标会话。轮询前 5 次间隔 300ms，之后 500ms，总超时 15 秒；`[data-chat-turn]` 一出现立即停止轮询。随后 `scrollIntoView({block:'center'})`，用 `getBoundingClientRect()` 与滚动容器相交校验，不在视口内再滚一次。高亮 `.dsj-jump-flash` 保持 2 秒，连续跳转会先清掉上一个高亮。失败状态由模块级 store 驱动面板 banner 与 `shell.overlay` 浮层，`retry()` 会先重新 `openSession` 再跳。
- **跨站防护**：`rejectCrossSite(req)` 拒绝 `Sec-Fetch-Site: cross-site`，以及 Origin 与 Host 不一致的浏览器请求；无 Origin/Host 的桌面 IPC 桥、`file://` 与 `Origin: null` 放行。它是浏览器跨站围栏，不是用户授权。
- **零构建**：`client.js` 是 `__ModuleLoader__.load({ id, factory(require) {...} })` 外壳，React 用 `require('react')`，没有打包产物依赖。

## 向后兼容

- 响应仍保留顶层 `hits`，字段名不变；旧客户端会忽略新增的 `groups`；
- 不传 `scope` 时等价 `dialog`，不传 `perSession` 时为 3；
- `ok`/`error`/`health` 原有字段保留，只新增 `scope`、`perSession`、`groups`、`scopes`、`defaultPerSession`；
- Client `groupsFromResponse()` 对没有 `groups` 的旧版 Host 会按扁平 `hits` 自动分组。

## 已知限制 / 待实测

1. **DOM 契约依赖 DSH 版本**：`[data-chat-turn]`、`[data-conversation-scroll]`、`[data-conversation-session]` 是 0.2.2-rc.5 的渲染实现细节；升级后若改名，跳转会失败（搜索仍可用）。
2. **`searchEvents` 逐会话调用有成本**：`limit=30, perSession=3` 通常 10–15 个会话；每个会话都要做一次会话内 FTS 查询，首搜可能比 v0.1 慢。
3. **FTS token 匹配**：`unicode61` 不匹配任意子串（例如 `AI` 不匹配 `BRAID`）；中文按 token 匹配，短词召回可能少。
4. **只搜当前模型表层**：`surface: current`；被编辑/替换掉的旧消息（shadowed）和纯日志事件不会命中。
5. **跳转受分页速度限制**：总超时 15 秒；命中非常久远的历史（几十页）或已归档会话可能超时，此时可点「重试」。
6. **标题命中不跳转**：标题没有对应的对话轮次，`turn: 0`，点击只打开会话。
7. **标题范围仍要读标题**：首次搜索会对候选分块调用 `readTitleSnapshots`，会话很多时首搜有成本；之后走 5 分钟缓存。
8. **跨站围栏不是用户授权**：路由只绑 loopback，`rejectCrossSite` 只拒绝跨站浏览器请求；同一用户的其他本机进程仍可访问该路由。
9. **没有游标分页**：响应不带 `nextCursor`，一次最多 50 条。
10. **UI 文案仍是内置中文**：`locale/*.json` 已补齐 `meta` 与 `ui` 的中英词条，但 v0.2 客户端尚未接入 `locale` 服务，英文词条供后续接入。
11. **未提供插件图标**：`plugin_manager` 使用默认 artwork。
12. **v0.2 尚未在真实宿主实测**：v0.1 已实测可用；本次多命中、scope、重试提示与 15 秒自适应需要 lead 在桌面端复验。

## Roadmap

- 客户端接入 `@deepseek-ai/dsh-client-locale`，让 `locale/ui` 真正切换中英；
- 游标分页 / 「加载更多」；
- 搜索历史、快捷键（Ctrl/⌘+K 打开面板、↑↓ 选择）；
- 会话列表按 workspace 分组、过滤已归档；
- 并行度/缓存进一步优化 `searchEvents` 首搜延迟；
- E2E：真实 DSH 会话里断言多命中分组、scope 切换与重试提示；
- 路由鉴权围栏与请求大小限制。

## 自检

```powershell
cd dsh-search-jump
node scripts/check.mjs
node scripts/prepack-check.mjs
```

当前结果：`check.mjs` **147 项通过，0 项失败**；`prepack-check.mjs` **全部检查通过**（纯本地假 ctx / 假 DOM，无网络、无真实 DSH）。

> 环境禁止 Node 子进程用管道捕获 stdio（`spawnSync` 会 EPERM），因此 `check.mjs` 用等价物：Host 走动态 `import()`（ESM 解析），Client 走 `vm.Script`（只解析不执行）。单独 `node --check lib/index.js` 与 `node --check client.js` 也都通过。
