# Changelog

本文件记录 dsh-search-jump 的对外变更。写法遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.5.1] - 2026-12-01

### Fixed

- **时间线（flat）视图永远显示空列表**：命中级分页把结果存进 latHits，但渲染分支只读 groups，因此 v0.5.0 的默认视图搜索后什么都看不到。
- 空状态判定同步改为按当前视图取数量（lat 看 latHits.length，grouped 看 groups.length）。
- **点击结果不跳转**：原实现先关面板再打开会话，而 DSH 的导航会取消「晚到的提交」，导致会话被自己取消。改为先 openSession（它本身会切换主视图），失败才关面板。
- **滚动容器兜底**：找不到 [data-conversation-scroll] 时，从任意消息行向上寻找可滚动祖先。
- 新增 window.__DSJ_DEBUG__ = true 诊断日志（每次跳转尝试打印 scroller/会话标记/行数/scrollTop）。

## [0.5.0] - 2026-12-01

### Added

- **时间线视图**（`view=flat`，新的默认）：结果不分组，**跨会话全局按命中时间倒序**，一条一条平铺；往下滑继续加载更早的命中。
- `maxHits`（默认 2000）/ `maxSessions`（默认 300）两个上限，触顶时响应置 `truncated:true`，客户端顶部给出「结果可能不完整」提示。
- flat 采用「整份结果缓存 + 分片」：首次请求扫描并合并成一份有序列表（查询级 LRU，容量 10、TTL 5 分钟，会话修订变化即失效），后续分页只做内存切片。
- 客户端面板新增「时间线 / 分组」切换。

### Changed

- 分组视图仍保留（`view=grouped`），行为与 0.4.1 一致：组间按会话 `updatedAt` 倒序、组内按命中时间倒序。
- `perSession` / `scanLimit` / `maxEvents` 现在只对 `grouped` 生效；`flat` 用 `maxHits` / `maxSessions` 控制规模。

## [0.4.1] - 2026-12-01

### Fixed

- **会话内命中排序改为时间倒序**（`time` 降序，同 `time` 按 `seq` 降序）。v0.4.0 是升序（旧的在前），与用户预期的“整个列表越新越靠前、往下滑看更早的命中”相反。
- 与之配套：cursor 的“会话内已返回偏移”现在指向**倒序**列表的下标——第一页给每个会话最新的命中，续页继续给更旧的那些，并集仍不重不漏。
- `cursor` 版本号升到 **3**：偏移语义变了，旧版本 cursor 一律按“非法 cursor”重置到首屏，避免用升序偏移去切倒序列表。
- 客户端仍只把新页命中追加到组末尾（新页本来就是更旧的命中），组头“共 N 条命中”不变。

### Changed

- `health.version` 升到 `0.4.1`；README 明确写出“会话间 `updatedAt` 倒序 + 会话内命中时间倒序”的排序语义与滚动方向。
- 自检更新受影响的升序断言为降序，并新增“跨页续拉后仍严格时间倒序（含同 `time` 按 `seq` 倒序）”与“首屏先给每个会话最新的命中”等断言（235 → 244 项）。

### Compatibility

- `sort=relevance` 未改动（候选顺序、组内按 `turn` 升序）。
- 响应字段与请求参数完全不变；`cursor` 变成版本 3，旧 cursor 会被判定非法并重置到首屏。

## [0.4.0] - 2026-12-01

### Added

- **命中级分页**：`sort=time` 的 `pageSize` 改为**每页命中条数**（默认 25，夹在 1–100），一页可跨多个会话，也可只取某会话的前 K 条。
- cursor 记录“当前会话在时间序列表中的位置 + 该会话内已返回的命中偏移”，并带 `q`/`scope`/`sort`/`pageSize`/`perSession` 签名。
- 进程内 LRU 命中缓存：按 `sessionId` 缓存整份命中列表，带会话修订指纹（`updatedAt`/`createdAt`/live 序号）+ TTL 10 分钟 + 容量 200，同一会话跨请求不重复 `searchEvents`。
- `maxEvents` 参数（默认 2000，夹在 1–20000）：单请求最多遍历的命中事件数，超限时返回已有结果 + `nextCursor` 继续。
- 响应新增 `scannedEvents`（本次实际遍历的命中数），分组新增可选 `hitTotal`（该会话命中总数）与 `hitTruncated`（会话命中数超过单会话上限）。
- `health` 新增 `paging: "hit"`、`maxPageSize`、`maxPerSession`、`maxSessionHits`、`sessionHitCache{capacity,ttlMs,size}`、`defaultMaxEvents`。
- 自检新增：30 条命中分 5 页的“不重不漏”不变式、cursor 签名重置、LRU 复用与容量/淘汰、事件数保护、跨会话切页、组内追加合并。

### Changed

- `perSession` 语义改为“**单次请求内**单会话最多返回多少条”（默认 20，夹在 1–50），不再是硬截断；下一页继续返回该会话剩余命中。
- 组内排序改为：先取到该会话的整份命中列表并按事件时间/`seq` 升序排序，再按偏移切片，所以续页命中追加到组末尾也不会乱序。
- 客户端组头显示“共 N 条命中”，随加载增长；结果按 `sessionId` 合并，新页命中追加到已有组末尾（不再重排，已渲染的行不会跳动）。
- cursor 版本升到 2；参数变化或 cursor 非法时返回首屏并置 `cursorReset: true`。
- 会话被删除时按 `updatedAt` 跳到更旧会话；新会话插到 cursor 锚点之前时本次分页跳过；锚点会话命中变少时旧偏移安全跳过。

### Fixed

- 同一会话里第 `perSession` 条之后的命中不再被永久丢弃（v0.3 的分页粒度是会话组，会漏）。

### Compatibility

- `sort=relevance` 保留 v0.2 行为：`searchSessions` 候选顺序、`groups`/`hits`、无游标分页。
- 顶层 `hits` 字段保留；旧客户端可忽略新增分页字段。
- `perSession` 默认值从 5 提升到 20、上限从 10 提升到 50（两种 sort 共用同一个参数）。

## [0.3.0] - 2026-12-01

### Added

- 默认 `sort=time` 时间序检索：按会话 `updatedAt` 倒序，游标分页返回 `nextCursor` / `hasMore`。
- 客户端结果列表无限滚动：`IntersectionObserver` + sentinel，支持加载中、没有更多、失败重试、空页自动续拉（最多 3 次）。
- 新增 `pageSize`（默认 8，1–20）、`cursor`、`sort`（`time` / `relevance`）参数。
- 同 `sessionId` 的新页分组会合并命中、去重，不重复组头。
- 切换 scope / 关键词 / 清空时取消在途请求并重置列表（`AbortController`）。

### Changed

- `perSession` 默认值从 3 提升到 5（上限仍 10）。
- `health` 版本升到 0.3.0，并暴露 `defaultSort`、`defaultPageSize`、`defaultScanLimit`。
- 时间序按会话 `sessionListMetadata.lastPromptAt`（live 优先、冷会话读 projection cache）排序，缺失时退回 `header.createdAt`。

### Compatibility

- `sort=relevance` 保留 v0.2 行为：`searchSessions` 候选顺序、`groups`/`hits`、无游标分页。
- 顶层 `hits` 字段保留；旧客户端可忽略新增分页字段。

## [0.2.0] - 2026-12-01

### Added

- 每个会话返回多条命中（`perSession`，默认 3，上限 10），结果按会话分组、组内按轮次升序。
- `scope` 查询参数：`dialog`（默认，用户/助手正文）、`title`（仅标题）、`all`（含工具输出）。
- 客户端面板新增搜索范围切换，切换后自动重新搜索。
- 跳转失败时在面板上给出可点击重试的提示。

### Changed

- 分页等待改为自适应间隔（前 5 次 300ms，之后 500ms，总超时 15s）。
- 目标出现后校验是否真的进入视口，未进入则再滚一次。
- 连续跳转时先清除上一次的高亮。

## [0.1.0] - 2026-12-01

### Added

- 首个可用版本：跨会话全文搜索，结果带会话标题、轮次号、角色与命中片段。
- `GET /search-jump/api/search?q=&limit=` 与 `GET /search-jump/api/health` 两个同源 JSON 路由。
- 侧栏「搜索跳转」入口与主栏整页面板。
- 点击结果打开会话，并通过 `[data-chat-turn]` + 滚动容器分页把视图跳到命中轮次，命中行高亮 2 秒。
- 跨站请求防护：校验 `Sec-Fetch-Site` 与 `Origin`/`Host`，拒绝非同源访问。
