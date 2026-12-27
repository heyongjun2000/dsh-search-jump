# dsh-search-jump

[![CI](https://github.com/heyongjun2000/dsh-search-jump/actions/workflows/ci.yml/badge.svg)](https://github.com/heyongjun2000/dsh-search-jump/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![version](https://img.shields.io/badge/version-0.7.8-blue.svg)](CHANGELOG.md)

> **新中智能软件** · 新中互联网科技团队（新中互科） · 新中信息技术 业务线

**把 DeepSeek 网页版的搜索，搬进 DeepSeek Harness —— 并且做得更准。**

网页版能搜到你在哪段对话里说过什么；这个插件不止能搜到，还**直接滚到那一轮、高亮那一句**。搜索范围还多出三类网页版搜不到的内容：折叠的工具调用、工具输出、以及归档会话（可选开关）。

![搜索跳转示意图：输入关键词 → 跨会话命中列表 → 自动滚到该轮并高亮](docs/demo.svg)

## 当前版本与兼容性（0.7.8）

- **2026-12-27：DSH 0.4.0-rc.1 兼容性维护。** 0.4.0-rc.1 的版本门会跳过旧范围 `>=0.2.2-rc.1 <0.4.0-0` 下的整个 bundle；0.7.8 把 `engines.dsh` 放宽到 `>=0.2.2-rc.1 <0.5.0-0`。逐项核对 0.4 升级说明和运行中服务：Host 的 `sessionQuery`（`readSession` / `readTitleSnapshots` / `searchSessions` / `searchEvents` / `listSessions`）、`sessionProjections.getProjections` / `getProjectionsFromCache`，客户端 `uiWorkspace.openSession`、三个槽位与 DOM 契约仍可用；没有发现需要改调用逻辑的破坏性变更。本次除版本声明、版本号、测试期望与文档外没有改运行逻辑。
- **验证范围**：在 DSH 0.4.0-rc.1 上，Host 离线自检 **533/533**、发布前检查、DOM 契约 **7/7** 均通过；插件重载后 `search-jump` 行 active。0.7.8 尚未在浏览器里做真实查询与点击回归；真实 UI 的完整验证基线仍是 0.7.6 在 DSH 0.3.0-rc.1 上的实测。详见 [CHANGELOG](CHANGELOG.md) 与 [已知限制](#已知限制--待实测)。
- **获取 0.7.8**：已发布到 npm（`latest`）并更新本仓库插件市场索引；本仓库 `main` 与 `v0.7.8` tag 也包含该兼容性维护。若镜像或 CDN 尚未同步，可用官方源安装，或从 GitHub 源码 / 本地目录安装。

## 和网页版比

| | DeepSeek 网页版 | dsh-search-jump |
|---|---|---|
| 搜索范围 | 云端对话正文 | 本机全部会话正文 |
| 点开结果 | 打开那段对话 | **滚到命中轮次并高亮那一句** |
| 工具调用 / 输出 | 不参与搜索 | 可选（「全部 + 工具」） |
| 归档会话 | 无此开关 | 默认排除，一键包含 |
| 结果视图 | 单一 | 时间线（严格全局倒序）/ 分组（按会话）/ 相关度 |
| 数据位置 | 云端索引 | **全在本机，不上传** |
| 可脚本化 | 无 | HTTP API：`/search-jump/api/search` |

## 三个真正超过网页版的地方

1. **定位精度** —— 网页版只把你带到对话里；这里直接定位到**第 N 轮**，在长回答中找出**含关键词的那一段**，再把**命中那句话**对齐到视口上方约 38% 处（不是把整段居中），并等宿主的懒加载把内容高度撑稳后再校准一次，所以落点不会「跳是跳到了，但那一句在屏幕外」。同一段里同一个词出现多次、或同一轮多段都含它时，用**命中片段的前后文**当指纹挑出那一处（不是简单取第一处）；目标轮的上下文完全对不上时，才去前后两轮里找明显更吻合的位置。那一句本身用 CSS Custom Highlight API 上色（`::highlight(dsj-match)`，只登记 Range，**不插节点、不改文字**）。**落点确认留 15 秒起**，按跳转耗时自动延长（最长 25 秒）——整段闪烁 5 个脉冲 + 蓝色描边 + 命中句黄底；期间有 watchdog 每 600ms 校验一次，宿主重渲染把节点换掉了会把高亮重新挂回去（所以不会「闪两下就停」）。会话有上百轮时也能到：先等目标会话真正挂载（不再在旧会话的轨道上乱点），轨道位置按**实测刻度间距**估算（长会话里轨道会被压缩），点了「加载并跳转到第 N 轮」还会再等这一轮加载出来才决定是否回退。翻旧账时省掉「打开 → 再翻半天」。

   没跳到位不会静默：跳得慢时底栏先显示「正在定位：第 N 轮…」，失败时显示「**没跳到第 N 轮**：原因」，只到了那一轮却没停到那一句时显示「**已到第 N 轮，但没停到那一句**」，都带「重试 / 关闭」。
2. **可搜折叠内容** —— 工具调用参数、工具输出这些默认折叠的记录也能搜。「对话」模式只看**界面上真正显示的正文**（用户消息 + 每轮的最终回答；中间步骤的叙述 DSH 会收进「已完成，用时 …」的折叠分组，不算正文），「全部 + 工具」把中间过程、工具调用一起搜，适合排查「当时那个命令是怎么跑的」，这类命中跳过去时会自动展开对应的折叠分组。
3. **本地 + 可编程** —— 索引和行为都在你机器上；同时提供 HTTP 接口，可以写脚本批量检索，或接进自己的工具链。

## 性能

- 有浏览/命中缓存时，常见查询**约 1 秒**；冷启动首次搜索需要逐会话读日志复核，最慢可到 10 秒左右。
- 扫描按会话活跃时间倒序推进，**边滑边扫**；`maxSessions` 只是单请求的扫描预算（默认 40），不影响最终完整性。

## 功能要点

- 左侧栏「搜索跳转」入口，打开占满主栏的搜索页；
- **默认按时间序（倒序）**：`flat` 视图跨会话按**命中事件时间**全局倒序（同 `time` 按 `seq` 倒序）——**整个列表越新越靠前，往下滑看到的是更早的命中**；扫描本身按会话 `updatedAt` 倒序分批进行，配合「安全水位」保证跨页不乱序；
- **命中级分页**：`pageSize` 数的是**命中条数**（默认 25），一页可跨多个会话；滑到底不断加载，直到「没有更多了」——**不重不漏**；
- **懒扫描、不设会话数硬上限**：预算用完返回 `nextCursor`，后续页继续扫；再多的会话最终都会出现在时间线里；
- 每个会话在**单次请求**内最多返回 `perSession` 条（默认 20），其余由下一页继续；
- 滑到底自动加载（`IntersectionObserver` + 不透明 `cursor`），底部有「正在加载…」「没有更多了」「加载失败：重试」「继续搜索」四种状态；
- 范围 `dialog` / `title` / `all`；`dialog` = 用户消息 + 每轮**最终回答**（中间 step 的叙述不显示、也不索引），`all` = 再加上中间过程与工具调用；归档默认排除、可勾选包含；同一对话的**不同分支各自独立返回**（分支是编辑后的不同版本，内容并不同）—— 重复去重只在**同一个会话内**生效，跨分支即便内容和命中片段逐字相同也各自保留、各自成组，不会被合并掉；
- 点击对话命中后打开会话并跳到对应轮次，失败给可点击重试提示。

## 文件

| 文件 | 作用 |
|---|---|
| [package.json](package.json) | 插件清单：`version 0.7.8`、`dsh.bundle.patch`、`dsh.client`、ESM 入口与 `engines` |
| [cordis.patch.yml](cordis.patch.yml) | bundle 层补丁：向 profile 插入 `id: search-jump` 一行 |
| [lib/index.js](lib/index.js) | Host：`/search-jump/api/*`、命中级分页/cursor、单会话命中 LRU、相关度回归、scope/perSession、标题与轮次、跨站防护 |
| [client.js](client.js) | 浏览器半边：侧栏行 + `main` 整页 + `shell.overlay` 失败提示；scope 切换、分组无限滚动、追加合并、跳转算法 |
| [locale/zh.json](locale/zh.json)、[locale/en.json](locale/en.json) | 插件管理器 `meta` + 面板/提示/分页文案的中英词条 |
| [scripts/check.mjs](scripts/check.mjs) | 自检：命中级分页不变式、cursor 签名、LRU、事件数保护、跨会话切页、组内追加、相关度回归、跳转/重试 |
| [scripts/prepack-check.mjs](scripts/prepack-check.mjs) | 发布前清单检查 |
| [docs/PUBLISH.md](docs/PUBLISH.md) | 首次发布与 GitHub 设置 |
| [docs/RELEASING.md](docs/RELEASING.md) | 发版手册：npm 发布、索引更新、CDN 刷新、报错对照 |
| [CHANGELOG.md](CHANGELOG.md) / [LICENSE](LICENSE) | 变更记录与 MIT 许可 |
| [README.md](README.md) | 本文件 |

## 安装

### 方式一：插件市场（推荐）

> 2026-12-27：市场索引与 npm 的 `latest` 为 **0.7.8**（支持 DSH 0.4.0-rc.1）。若国内镜像或 jsDelivr CDN 尚未同步、仍返回旧版本，可直接指定官方 registry：`npm i -g dsh-search-jump@0.7.8 --registry=https://registry.npmjs.org`，或从 GitHub `main` / `v0.7.8` 源码、本地目录安装。

1. 打开 **插件** → 切到 **发现** 标签页
2. 点 **添加索引源**，填入：

```text
https://gcore.jsdelivr.net/gh/heyongjun2000/dsh-search-jump@main/market/index.json
```

3. 索引里会出现「**搜索跳转**」，点安装即可。

> 换用其他地址（都能取到同一份内容，网络不同可用性不同）：
>
> ```text
> https://fastly.jsdelivr.net/gh/heyongjun2000/dsh-search-jump@main/market/index.json
> https://gh-proxy.com/https://raw.githubusercontent.com/heyongjun2000/dsh-search-jump/main/market/index.json
> https://raw.githubusercontent.com/heyongjun2000/dsh-search-jump/main/market/index.json
> ```

索引是本仓库的 [market/index.json](market/index.json)，格式为 DSH 插件市场索引格式 1（已用官方 `parseMarketIndex` 校验）。

索引里的安装源是 **npm**（`dsh-search-jump@latest`），国内会自动走镜像，不需要代理。也可以直接：

```powershell
npm i -g dsh-search-jump --registry=https://registry.npmmirror.com
```

### 方式二：从本地目录安装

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
2. 选择范围和视图：
   - **对话**搜索用户消息和助手回复的正文。先用 FTS5 找候选，再用正文复核并生成摘录。仅出现在工具名、调用参数或思考块中的词会被过滤。
   - **标题**按会话标题匹配。**全部**也搜索索引中的工具内容。
   - **视图**：**时间线**（默认，不分组，全局严格时间倒序）· **分组**（按会话折叠成组）。
3. 输入关键词，回车或点「搜索」（250ms 防抖）。
4. **时间线视图**：结果是一条一条平铺的列表，跨会话也按命中时间倒序 —— 最新的一条在最上面，往下滑看到的是更早的命中。
   **分组视图**：组头显示「共 N 条命中」并随滚动增长；组间按会话最近活动时间倒序，组内按命中时间倒序；点对话命中会打开会话并跳到对应轮次，标题命中只打开会话。
5. 结果底部：
   - 向下滚动时 sentinel 进入视野 → 自动加载下一页命中（更早的命中）；
   - 加载中显示「正在加载…」；
   - 没有更多显示「没有更多了」；
   - 失败显示「加载失败：…」+「重试」；
   - 连续 3 个空页后自动续拉暂停，显示「继续搜索」按钮（避免无命中时空转）。
6. 切换范围、视图或关键词会立即取消在途请求并清空列表；分页请求使用 `AbortController`。
7. 分组视图里没有「显示更多」按钮：一个会话更旧的命中会随滚动陆续追加到该组末尾。

## 跳转

点击对话命中后，`jumpToTurn` 按「快路径 → 慢路径」两级执行：

1. **快路径（优先走轮次轨道）**：打开会话后先找会话右侧的**轮次轨道**（TurnNavigator）刻度，直接 `click()` 目标轮对应的按钮——这是 Chat 自己的入口，会**一次性加载并定位**到该轮，不用从顶部逐页翻。
   - **先等目标会话真的挂上**（轮询 `[data-conversation-session]`，最多 2.5s）：轮数多的会话首屏慢，早点点轨道会点在**旧会话**的刻度上；
   - 刻度是 `<button data-index={index} aria-label="跳转到第 N 轮 | 加载并跳转到第 N 轮">`；轨道是虚拟列表（只挂载可见刻度），所以先估算位置滚过去，再在挂载出来的刻度里找；
   - 估算用的是**实测刻度间距**（由已挂载刻度的 `offsetTop` 差 / `data-index` 差算出），长会话里轨道被压缩到 2px 一格也能一次到位；拿不到几何时退回 `10px/格` + `±200px` 微调；
   - 优先用 `data-index`（并用 `aria-label` 反推出的偏移量校正版本差异），其次用 `aria-label` 匹配「第 N 轮」/「turn N」；
   - 估算偏了会按已挂载刻度的方向 ±200px 微调，最多 6 次；
   - 点中后以 100ms 间隔轮询最多 3s，等 `[data-chat-turn="N"]` 出现；点的是「加载并跳转到第 N 轮」时再给这一轮 **1.2s** 加载时间，**它一出现就停在那一轮**，不回退（回退会把 `scrollTop` 拽回顶部，等于撤销跳转）。
2. **慢路径（自动回退）**：轨道没渲染、刻度点不到，或点击后目标轮在（3s + 1.2s）内仍未出现时，退回 v0.5 的「`scrollTop = 0` 触发历史分页 + 轮询」逐页回溯（总超时 12s，间隔 250ms/400s，每 2 次点一次「加载更早」）；快路径失败**不会**直接判跳转失败。

### 落点对齐（跳到哪里算「到了」）

找到目标轮只是第一步，真正停在哪一句还做了这些：

1. **按命中文本对齐**：用 `Range` 拿到命中那一段文字的几何，把**它**滚到视口上方约 **38%** 处（不是把整段居中），并只写会话容器的 `scrollTop`（不用 `scrollIntoView`，免得顺带滚动页面）；
2. **等布局稳定**：连续两次测量位移 ≤ 2px 才算到位（最多 900ms），期间宿主的懒加载 / 图片 / 代码高亮把高度撑开也不会把落点顶偏，稳定后再校准一次；
3. **同一处消歧**：同一段里同一个词出现多次、或同一轮多段都含它时，用**命中片段的前后文**当指纹挑吻合度最高的那一处；同一轮有多条 assistant 消息时取吻合度最高的那条（不是 DOM 里第一条）；目标轮上下文**完全对不上**时，才去前后各 2 轮里找明显更吻合的位置；
4. **折叠内容**：命中落在「已完成，用时 …」的折叠过程分组里（`data-chat-turn` + `data-step-process` + `aria-expanded="false"`，或 `button[data-turn-process]`）时，先展开这一轮再找，展开后更吻合才换落点；
5. **确认**：整段闪烁 5 个脉冲（约 8s）+ 蓝色描边，命中句用 CSS Custom Highlight API 单独上色，默认留 **15 秒**、跳得慢最多 **25 秒**；期间 watchdog 每 600ms 校验一次，宿主重渲染换掉节点会把高亮重新挂回。

失败时底栏提示会写清楚：`没跳到第 N 轮：<原因>`（含 `未找到轮次轨道`、`轨道点击后 Ns 内目标轮未出现`、`翻到底仍未找到第 N 轮`、`打不开这个会话`），或 `已到第 N 轮，但没停到那一句：<原因>`（认不到原词 / 页面没滚动过去）；跳转超过 350ms 未结束会先显示 `正在定位：第 N 轮…`。提示带「重试 / 关闭」，重试会重新打开会话再跳一次。

### 排障：`window.__DSJ_DEBUG__`

在浏览器控制台执行：

```js
window.__DSJ_DEBUG__ = true
```

再点一条结果，控制台会输出跳转全过程：

- `rail: 估算位置`、`rail: 点中刻度`（含实际点中的 `aria-label` 与 `data-index`）；
- `rail poll`：快路径每次轮询的 `scrollTop`、已加载行数与是否命中；
- `scroll attempt`：慢路径每次尝试的会话标记、`scrollTop` 与已加载行数；
- 结束时 `[dsh-search-jump] jump done { mode: 'rail' | 'scroll', turn, ms }`。

`__DSJ_DEBUG__` 关闭时这些日志一条都不会输出（只保留失败时的 `console.warn`）。排查完记得设回 `false`。

> 依赖 DSH 的 DOM 契约：`[data-conversation-scroll]`、`[data-chat-turn]`、`[data-conversation-session]`，以及轨道刻度的 `button[data-index]` + `aria-label`。

## 接口

Host 只注册**同源 GET**，客户端从渲染进程 `fetch` 相对路径（桌面宿主会 403 非渲染进程的请求）。

### `GET /search-jump/api/search`

| 参数 | 默认 | 说明 |
|---|---|---|
| `q` | 空 | 查询词，trim 后截到 200 字符；空串直接返回空结果 |
| `scope` | `dialog` | `dialog` / `title` / `all`；非法值回退 `dialog` |
| `archived` | `exclude` | `exclude`（默认，不搜归档）/ `include`（含归档） |
| `sort` | `time` | `time` / `relevance`；非法值回退 `time` |
| `view` | `flat` | 仅 `sort=time`：`flat`（时间线，全局时间倒序）/ `grouped`（按会话分组）；非法值回退 `flat` |
| `pageSize` | `25` | **每页命中条数**，夹在 1–100 |
| `perSession` | `20` | 仅 `grouped`：单次请求内单会话最多返回的命中数，夹在 1–50 |
| `scanLimit` | `40` | 仅 `grouped`：单次请求最多扫描的会话数，夹在 1–200 |
| `maxEvents` | `2000` | 仅 `grouped`：单次请求最多遍历的命中事件数，夹在 1–20000 |
| `maxHits` | `2000` | 仅 `flat`：整条时间线最多保留/发出的命中条数，夹在 1–20000；真正触顶才置 `truncated:true` |
| `maxSessions` | `40` | 仅 `flat`：**单次请求的会话扫描预算**（不是总量上限），夹在 1–3000；预算耗尽只影响这一页的延迟，后续页继续扫完 |
| `cursor` | 空 | 上一页返回的不透明字符串；仅 `sort=time` 使用 |
| `limit` | `30` | 仅 `sort=relevance` 的结果条目数上限，夹在 1–50 |

`flat` 与 `grouped` 的分页模型不同：

- `flat`：**按需懒扫描 + 安全水位（watermark）增量分页**。服务端按 `updatedAt` 倒序一批批扫描会话（每批 8 个、批内并发 4），把命中并进一个全局有序 buffer；只有 `time > frontier`（`frontier` = 下一个未扫描会话的 `updatedAt`）的命中才允许发出，因此跨页拼接严格 `time` 单调不增、同 `time` 按 `seq` 倒序。每页只消耗 `maxSessions` 个会话的扫描预算，没凑满就再扫下一批；预算耗尽或全部扫完就返回已拿到的安全命中 + `nextCursor`，下一页接着扫，**不会因为会话数上限漏掉任何会话**。状态按 `(sort, q, scope, maxHits)` 缓存 5 分钟，pageSize 与扫描预算不影响复用；已扫描会话修订变化时整份重建，并跳过已发出的命中。
- `grouped`：沿用 v0.4 的命中级游标，逐会话推进。

`flat` 响应里的分页/诊断字段：

| 字段 | 含义 |
|---|---|
| `truncated` | **只有 `maxHits` 真正截断命中时**才为 `true`；因扫描预算暂时没扫完不算截断 |
| `hasMore` | 还有安全命中或还有未扫描会话；为 `true` 时客户端可继续无限滚动 |
| `scannedSessions` | **本次请求**实际扫描的会话数（≤ `maxSessions`） |
| `scannedSessionsTotal` | 该查询状态累计扫描的会话数（跨页只增不减） |
| `totalHits` | 目前**已确认可安全发出**的命中数（= 已发出 + buffer 安全前缀，且不超过 `maxHits`），会随扫描推进增长 |
| `totalSessions` | `listSessions()` 返回的会话总数 |

成功响应（`sort=time` 第一页）：

```json
{
  "ok": true,
  "query": "关键",
  "scope": "dialog",
  "sort": "time",
  "limit": 30,
  "pageSize": 25,
  "scanLimit": 40,
  "maxEvents": 2000,
  "perSession": 20,
  "total": 25,
  "groups": [
    {
      "sessionId": "session-a",
      "title": "会话 A",
      "cwd": "C:\\…",
      "bestRank": 0,
      "bestTime": 1760000000200,
      "updatedAt": 1760000000200,
      "hitTotal": 30,
      "hits": [ /* 最新的 20 条命中，按事件时间倒序（新→旧） */ ]
    },
    {
      "sessionId": "session-b",
      "title": "会话 B",
      "cwd": "C:\\…",
      "bestRank": 1,
      "bestTime": 1760000000100,
      "updatedAt": 1760000000100,
      "hitTotal": 8,
      "hits": [ /* 5 条命中 */ ]
    }
  ],
  "hits": [ /* 与 groups[].hits 相同的扁平数组，共 25 条 */ ],
  "nextCursor": "eyJ2IjoyLCJzaWciOi…",
  "hasMore": true,
  "scanned": 2,
  "scannedEvents": 30,
  "cursorReset": false
}
```

下一页把 `nextCursor` 原样放进 `cursor`，同一会话**更旧的剩余命中**会追加返回：

```json
{
  "ok": true,
  "query": "关键",
  "scope": "dialog",
  "sort": "time",
  "pageSize": 25,
  "perSession": 20,
  "total": 25,
  "groups": [
    { "sessionId": "session-a", "hitTotal": 30, "hits": [ /* 更早的 10 条（倒序第 21–30 条） */ ] },
    { "sessionId": "session-b", "hitTotal": 8, "hits": [ /* 更早的 3 条（倒序第 6–8 条） */ ] },
    { "sessionId": "session-c", "hits": [ /* 最新的 12 条 */ ] }
  ],
  "hits": [ /* 10 + 3 + 12 = 25 条 */ ],
  "nextCursor": "eyJ2IjoyLCJzaWciOi…",
  "hasMore": true,
  "scanned": 3,
  "scannedEvents": 0,
  "cursorReset": false
}
```

> 第二页 `scannedEvents` 为 0，是因为会话 A/B/C 的命中列表已在上一次请求里读入进程内 LRU，本次没有再调
> `searchEvents`。

失败（HTTP 仍为 200，避免客户端把逻辑错误当网络错误）：

```json
{ "ok": false, "error": { "message": "…", "code": "SESSION_QUERY_…" } }
```

### 分页语义（命中级）

- `pageSize` 数的是**命中条数**，不是会话分组数；`total` 是本页命中条数。
- 一页可以跨多个会话，也可以只取到某个会话的前 K 条（`K ≤ perSession`）。
- `perSession` 只限制**本次请求内**单会话的占比；该会话没返回完的命中由下一页继续，**不会被丢弃**。
- **排序（时间序）**：`flat` 把所有会话的命中放进一条全局时间线，按命中 `time` 倒序（同 `time` 按 `seq` 倒序）；`grouped` 会话之间按 `updatedAt` 倒序、会话内部按命中时间倒序。两种视图都是“越新越靠前”，**往下滑拿到的是更早的命中**。
- 因此第一页给每个会话的是它**最新**的一批命中；同一会话更旧的命中在后续页里**追加到该组末尾**。
- `updatedAt` 取会话的 `sessionListMetadata.lastPromptAt`（live 投影优先，冷会话读 projection cache），都没有时退回 `header.createdAt`，与 sidebar 会话列表口径一致。
- 单次最多扫描 `scanLimit` 个会话、最多遍历 `maxEvents` 条命中；触顶时返回已有结果 + 新的 `nextCursor`，客户端自动续拉。
- `hasMore:false` / `nextCursor:null` 表示到底。

**不变式**：对同一组 `q`/`scope`/`sort`（`flat` 还要求 `maxHits` 不变），反复跟随 `nextCursor` 直到
`hasMore:false`，拿到的是**全部命中**，不重不漏；`flat` 跨页拼接后仍严格 `time` 单调不增（同 `time` 按 `seq` 倒序）。
`scripts/check.mjs` 用「200 个会话、120 个有命中、pageSize=25 翻到底」断言并集等于全集且无重复，
并用「小扫描预算」「安全水位」「修订失效重建」等用例覆盖懒扫描路径。

### cursor 失效与重置

`cursor` 是 base64url 编码的不透明 JSON，客户端**不要解析**。

`flat` 的 cursor 记录查询签名 + **已发出的命中计数**（与 `pageSize` 无关）：

```json
{
  "v": 4,
  "sig": "[\"time\",\"关键\",\"dialog\",\"flat\"]",
  "view": "flat",
  "offset": 25
}
```

`grouped` 的 cursor 记录查询签名 + **锚点会话**（`id` / `updatedAt` / 列表下标）+
**该会话内已返回的命中偏移**（偏移是**倒序**列表的下标：已经给出最新的若干条，续页从更旧的继续）：

```json
{
  "v": 4,
  "sig": "[\"time\",\"关键\",\"dialog\",\"grouped\",25,20]",
  "view": "grouped",
  "anchor": { "id": "session-a", "updatedAt": 1760000000200, "index": 0 },
  "pending": [["session-a", 20], ["session-b", 5]]
}
```

- `flat`：`q` / `scope` / `sort` 任一变化 → 重置；`pageSize` / `maxSessions` 变化**不会**重置（偏移语义与它们无关）。
- `grouped`：`q` / `scope` / `sort` / `pageSize` / `perSession` 任一变化 → 服务端忽略 cursor，从头返回第一页，并置 `cursorReset: true`；客户端会用它替换当前列表。
- cursor 格式错误 / 超长 / 版本不符 → 同上。
- `flat` 缓存被 LRU 淘汰或进程重启后带 cursor 请求 → 从头重建状态，并消费前 `offset` 条安全命中再续页；`offset` 越过全部命中时返回空结果 + `cursorReset:true`。
- 锚点会话被删除 → 按 `updatedAt` 找第一条更旧的会话继续，不报错、不重复。
- 新会话插到锚点之前，或某个未扫描会话刚产生新活动并移动到锚点之前 → 本次分页会跳过它，直到用户重新搜索；这是有意的「快照式分页」。
- 锚点会话命中变少（旧偏移越过列表末尾）→ 安全跳过该会话，继续下一页。
- 同一 `updatedAt` 的会话按 `id` 升序打破平局。

### `GET /search-jump/api/health`

```json
{
  "ok": true,
  "service": "dsh-search-jump",
  "version": "0.7.8",
  "sessionQuery": true,
  "scopes": ["dialog", "title", "all"],
  "sorts": ["time", "relevance"],
  "defaultSort": "time",
  "defaultPageSize": 25,
  "defaultPerSession": 20,
  "defaultScanLimit": 40,
  "defaultMaxEvents": 2000,
  "defaultMaxHits": 2000,
  "defaultMaxSessions": 40,
  "maxPageSize": 100,
  "maxPerSession": 50,
  "maxMaxHits": 20000,
  "maxMaxSessions": 3000,
  "maxSessionHits": 500,
  "sessionHitCache": { "capacity": 200, "ttlMs": 600000, "size": 0 },
  "paging": "hit"
}
```

## 实现要点

- **命中级分页**：`listSessions()` 拿全量 header → 按 `updatedAt` 倒序 → 游标定位锚点 → 从锚点起逐会话取命中列表 → 每会话切 `perSession` 条、直到凑满 `pageSize` 条 → 剩下的会话/偏移写进下一个 cursor。
- **flat 安全水位增量扫描**：查询状态保存 `sorted` 快照、`nextIndex`、`frontier`、`buffer`、`emitted`、`revisions` 等；每批 8 个会话（批内并发 4）扫描后重算 `frontier = sorted[nextIndex].updatedAt`，buffer 按 `(time desc, seq desc, sessionId)` 排序，只从「`time > frontier`」的安全前缀出页。这样既不用一次扫完全部会话，也不会把尚可能被未扫描会话“插队”的命中提前发出。`maxSessions` 只限制单请求的批数；`nextIndex` 保证下一页不重扫。已扫描会话修订变化时用旧状态的 `deliveredKeys` 重建，跨页不重复。
- **顺序一致的追加**：`searchEvents` 返回的是**相关度**顺序（`match_count`、`document_length`、`time DESC`、`seq DESC`），所以先把该会话的整份命中列表读全、按 (time desc, seq desc) 排好，再按偏移切片。这样第一页是每个会话最新的命中、续页是更旧的命中，客户端只需 append 就保持“越往下越旧”。
- **单会话命中 LRU**：键是 `sessionId`，值是整份命中列表 + 会话修订指纹（`updatedAt`/`createdAt`/live 序号）+ TTL 10 分钟，容量 200；同一会话跨页/跨请求不再重复 `searchEvents`，会话有新活动时指纹变化自然失效。
- **读全量**：后端 `searchEvents` 的 `limit` 上限默认 100（`maxLimit`），所以单会话命中列表是用 provider cursor 连续翻页拼出来的；后端 `maxLimit` 更小时自动从 100 降到 20 重试。
- **事件数保护**：一次请求里累计 `searchEvents` 返回的行数超过 `maxEvents` 就停手，返回已有结果 + `nextCursor`；`scanned`/`scannedEvents` 分别记录扫描会话数与遍历命中数。
- **标题范围**：时间序下按扫描窗口批量 `readTitleSnapshots` 做包含匹配，不查 FTS；每个会话最多 1 条命中。
- **标题/轮次**：标题与 `turn/start` 序列各缓存 5 分钟；组内命中补 `turn` 后按既定顺序输出。
- **无限滚动**：客户端在结果底部放 sentinel，`IntersectionObserver` 的 `root` 是面板自己的滚动容器；新页按 `sessionId` 合并到已有组、命中去重、只追加不重排。
- **去重口径**：按「**可见位置**」= 会话 + 轮次 + 角色 + 归一化命中片段去重（首屏、flat 追加、分组跨页三处都做）。同一可见位置可能对应多个事件（编辑/重写后的新旧投影、重复索引），只按 `eventSeq` 去重会留下看起来一模一样的行。去重**只在同一个会话内**生效：同一对话的不同版本分支各自保留、各自成组；没有片段可比（或会话身份缺失）时不合并。
- **取消**：`AbortController` tracker 在新搜索/换 scope/清空/卸载时 abort 旧请求；过期响应按 `seq` 丢弃。
- **零构建**：`client.js` 是 `__ModuleLoader__.load({ id, factory(require) {...} })` 外壳，React 走 `require('react')`。

## 向后兼容

- 顶层 `hits` 仍保留，字段名不变；旧客户端可忽略新增的 `groups` / `nextCursor` / `hasMore` / `scannedEvents`。
- 不传 `sort` 时默认 `time`；显式 `sort=relevance` 保持 v0.2 的候选顺序与 `groups`/`hits` 结构。
- `perSession` 默认从 5 提到 20、上限从 10 提到 50；显式传旧值（例如 `perSession=3`）仍可复现旧行为（在相关度模式下就是每会话 3 条）。
- `limit` 继续服务相关度模式；时间序用 `pageSize`。
- `health` 原有字段保留，新增 `defaultMaxEvents` / `maxPageSize` / `maxPerSession` / `maxSessionHits` / `sessionHitCache` / `paging`。

## 已知限制 / 待实测

1. **DOM 契约依赖 DSH 版本**：`[data-chat-turn]`、`[data-conversation-scroll]`、`[data-conversation-session]`，以及轨道刻度的 `button[data-index]` + `aria-label` 都是 DSH 的渲染实现细节（0.2.2-rc.5、0.3.0-rc.1、0.3.0-rc.4 与 0.4.0-rc.1 均已在 `scripts/check-dsh-contract.mjs` 里核对通过）；升级后若改名，快路径会失效（随后自动回退慢路径，最坏情况是跳转失败）。
2. **`data-index` 与轮次的对应**：官方源码里它是轨道 `items` 的下标（通常 `turn - 1`），插件用 `aria-label` 反推偏移量校正在 0.2.2-rc.5 / 0.3.0-rc.1 上都点得准，但仍保留「文案与下标冲突就不点」的保护；若某版本换了口径，`rail: 点中刻度` 日志会显示 `confirmed: false`。
3. **轨道是虚拟列表**：窗口太窄、轨道未渲染时，实测间距估算 + `±200px` 微调仍可能找不到目标刻度；此时快路径返回 false，退回慢路径（正确性不受影响，只是变慢）。
4. **分页是快照式的**：flat 状态绑定首次请求时的会话列表（5 分钟 TTL）；cursor 不绑定会话列表代数，新会话/新活动插到已发出区间之前会被跳过，重新搜索即可。已扫描会话的修订变化会触发整份重建。
5. **单会话命中上限 500 条**：超过时该组标记 `hitTruncated`，只返回时间序前 500 条（避免一次请求把超大历史整份拉进内存）。正常会话远达不到这个量级。
6. **`updatedAt` 依赖投影服务**：live 读 `sessionProjections.getProjections`，冷会话读 `sessionProjections.getProjectionsFromCache`（0.7.7 起）；旧宿主没有新接口时才回退到 `snapshot` / `sessionProjectionCache.cachedSnapshot`。都不可用时退回 `header.createdAt`，时间序会退化为创建时间序。
7. **读全量命中列表的成本**：第一次碰到某个会话会把它的命中列表读到 500 条以内（后端 `limit` 上限 100，最多约 5 次 `searchEvents`）；LRU 命中后为 0 次。命中极多的会话首次加载会稍慢。
8. **空页可能慢**：flat 的 `maxSessions`（默认 40）是**单请求扫描预算**；如果命中时间远早于会话 `updatedAt`，安全水位会把它们压后，可能连续几页只有很少/没有命中。客户端最多自动续拉 3 个空页，之后显示「继续搜索」按钮等用户手动继续；`hasMore` 始终为 `true` 直到真正扫完。
9. **FTS token 匹配**：`unicode61` 不匹配任意子串（例如 `AI` 不匹配 `BRAID`）；中文按 token 匹配。
10. **只搜当前模型表层**：`surface: current`；被编辑/替换掉的旧消息（shadowed）和纯日志事件不会命中。
11. **标题命中不跳转**：标题没有对话轮次，`turn: 0`，点击只打开会话。
12. **跨站围栏不是用户授权**：`rejectCrossSite` 只拒绝 `Sec-Fetch-Site: cross-site` 与 Origin/Host 不一致；同用户的其他本机进程仍可访问 loopback 路由。
13. **UI 文案仍是内置中文**：`locale/*.json` 已补齐 `meta` 与 `ui` 中英词条，但客户端尚未接入 `locale` 服务。
14. **未提供插件图标**：`plugin_manager` 使用默认 artwork。
15. **已在真实宿主验证，但仍受宿主实现影响**：0.7.6 在桌面端 DSH 0.3.0-rc.1 上跑过轨道快路径、慢路径、折叠内容展开、长会话（上百轮）与 6 组真实跳转问题；0.7.7 在 DSH 0.3.0-rc.4 上完成了 Host 离线回归与 DOM 契约检查；0.7.8 在 DSH 0.4.0-rc.1 上完成了 Host 离线回归与 DOM 契约检查，插件行已恢复 active，但尚未做真实浏览器查询与点击回归。仍依赖上面列出的 DOM 契约，宿主改渲染时先跑 `scripts/check-dsh-contract.mjs`。
16. **自动展开会改你的界面状态**：命中在折叠的过程分组里时，插件会替你点开那一轮的分组（否则那一段永远不可见）。`对话` 范围已经排除了中间步骤，只有 `全部 + 工具` 才会遇到这种情况。
17. **`对话` 范围以「每轮最终回答」为准**：live 会话进行中，最后一个 step 的 `assistant/message` 会被当成最终回答；后续 step 出现后，某条命中可能从 `对话` 结果里消失（`全部 + 工具` 里仍在）。
18. **`对话` 范围的判定依赖轮次边界**：老日志若没有 `turn/start` 事件，插件不做「最终回答」过滤（避免把整轮的命中全删掉）。

## Roadmap

- 客户端接入 `@deepseek-ai/dsh-client-locale`，让 `locale/ui` 真正切换中英；
- 把 cursor 绑定到会话列表代数，进一步减少快照式分页的漏页；
- 搜索结果按 workspace 分组、过滤已归档；
- 并行度 / 缓存优化空页扫描；
- E2E：真实 DSH 会话里断言命中级分页、自动续拉与跳转；
- 路由鉴权围栏与请求大小限制。

## 自检

```powershell
cd dsh-search-jump
node scripts/check.mjs
node scripts/prepack-check.mjs
node scripts/check-dsh-contract.mjs   # 需要本机装有 DSH，否则自动跳过
```

当前结果（0.7.8 / DSH 0.4.0-rc.1）：`check.mjs` **533 项通过，0 项失败**；`prepack-check.mjs` **全部检查通过**；`check-dsh-contract.mjs` **7/7**（纯本地假 ctx / 假 DOM / 假虚轨道，无网络；契约检查需要本机装 DSH，没装会自动跳过）。

### DSH 契约检查

跳转依赖四处**非公开**的 DOM/文案契约，DSH 升级时最容易碎：

| 契约 | 用途 |
|---|---|
| `[data-conversation-scroll]` | 会话滚动容器 |
| `[data-conversation-session]` | 判断是否已切到目标会话 |
| `[data-chat-turn="N"]` | 定位目标轮次的消息行 |
| `button[data-index]` + `aria-label`「跳转到第 N 轮」/「加载并跳转到第 N 轮」 | 轮次轨道快路径 |

`node scripts/check-dsh-contract.mjs` 会直接读 `app.asar` 校验这些标记是否仍在；**找不到 DSH 安装时跳过**（退出码 0），所以 GitHub Actions 上也能跑。DSH 升级后先跑它，红了就说明要跟着改选择器。

可用 `DSH_INSTALL_DIR` 指定安装路径（默认 `D:\deepseek harness\resources\app.asar\dsh`）：

```powershell
$env:DSH_INSTALL_DIR="$env:LOCALAPPDATA\Programs\dsh\node_modules\@deepseek-ai\dsh"
node scripts/check-dsh-contract.mjs
```

> 环境禁止 Node 子进程用管道捕获 stdio（`spawnSync` 会 EPERM），因此 `check.mjs` 用等价物：Host 走动态 `import()`（ESM 解析），Client 走 `vm.Script`（只解析不执行）。单独 `node --check lib/index.js` 与 `node --check client.js` 也都通过。
