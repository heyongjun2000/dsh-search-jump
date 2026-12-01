# Changelog

本文件记录 dsh-search-jump 的对外变更。写法遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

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
