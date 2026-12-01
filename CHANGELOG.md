# Changelog

本文件记录 dsh-search-jump 的对外变更。写法遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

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
