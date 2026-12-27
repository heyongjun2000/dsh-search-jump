# Changelog

本文件记录 dsh-search-jump 的对外变更。写法遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.7.8] - 2026-12-27

### Changed

- **适配 DSH 0.4.0-rc.1**：`engines.dsh` 从 `>=0.2.2-rc.1 <0.4.0-0` 放宽到 `>=0.2.2-rc.1 <0.5.0-0`。0.4.0-rc.1 的版本门会跳过旧范围下的整个 bundle；放宽后 `search-jump` 行恢复加载。纯属陈旧声明，没有发现需要改动的接口：
  - Host 运行中的 `sessionQuery` 仍提供 `readSession` / `readTitleSnapshots` / `searchSessions` / `searchEvents` / `listSessions`，`sessionProjections.getProjections` / `getProjectionsFromCache` 也仍在；旧 `snapshot` / `cachedSnapshot` 继续只作旧宿主回退；
  - Client 的 `uiWorkspace.openSession` 签名不变，`slots` 注入的 `sidebar.panellist` / `main` / `shell.overlay` 仍可注册；
  - `scripts/check-dsh-contract.mjs` 在 0.4.0-rc.1 安装包上 **7/7** 通过（滚动容器、会话根节点、消息行、轨道刻度、跳转/加载文案）。
- 本次除版本号、`engines.dsh` 声明、测试期望和文档外没有改运行逻辑。0.4.0-rc.1 上 `check.mjs` **533 项通过，0 项失败**，`prepack-check.mjs` 全部检查通过；插件重载后 `search-jump` 行 active。完整真实浏览器点击回归的历史基线仍是 0.7.6 在 DSH 0.3.0-rc.1 上的实测，0.7.8 尚未在浏览器里做真实查询与点击回归。

## [0.7.7] - 2026-12-22

### Fixed

- **DSH 0.3.0-rc.4：冷会话的 `updatedAt` 退化为 `createdAt`**。`sessionProjectionCache.cachedSnapshot` 已在 rc.4 删除，`sessionProjections.snapshot` 也已标为弃用；原实现只读这两个旧接口，非 live 的会话全部读不到 `sessionListMetadata.lastPromptAt`，时间序会按创建时间而不是最后活动时间排列。
  现在 live 会话优先走 `sessionProjections.getProjections(subject, ['sessionListMetadata'])`，冷会话走 `sessionProjections.getProjectionsFromCache(header, ['sessionListMetadata'])`；旧 `snapshot` / `cachedSnapshot` 只作为旧宿主兼容回退保留，`engines.dsh` 的支持范围不变。

### Changed

- **自检对齐 rc.4 的真实服务形状**：删掉测试替身里的 `cachedSnapshot`，新增 live 热读 / 冷会话零 I/O 读取 / 旧宿主回退的回归断言。`check.mjs` 从 528 项增至 **533 项通过，0 项失败**；`check-dsh-contract.mjs` 在 rc.4 上 **7/7**。
- 这是兼容性维护版：rc.4 上完成了 Host 离线回归与 DOM 契约检查，**尚未做真实浏览器点击回归**；真实 UI 的完整验证基线仍是 0.7.6 的 DSH 0.3.0-rc.1。

## [0.7.6] - 2026-12-13

### Changed

- 适配 DSH 0.3.0-rc.1：`engines.dsh` 从 `>=0.2.2-rc.1 <0.3.0-0` 放宽到 `>=0.2.2-rc.1 <0.4.0-0`。0.3.0-rc.1 挡住了旧范围，但逐项核对下来**没有任何接口变更**，纯属陈旧声明：
  - 宿主 `sessionQuery` 仍在，`readSession` / `readTitleSnapshots` / `searchSessions` / `searchEvents` / `listSessions` 签名不变；
  - `webServer.register({ kind: 'prefix', path, handler })` 仍是 `WebRoute`（`kind: 'exact' | 'prefix'`）；
  - 客户端 `slots`（`register` + `inject`）、`uiWorkspace.openSession`、`layout.selectPanel` 不变；
  - 槽位 `sidebar.panellist`（list/id+order+label）、`main`（keyed/key）、`shell.overlay`（list/id+order+label）注册参数不变。
- `scripts/check-dsh-contract.mjs` 在 0.3.0-rc.1 上复跑：7/7 契约全过（滚动容器、会话根节点、消息行、轨道刻度 `button[data-index]`、`turnNavigation.jump`、中文跳转/加载文案）。

### Fixed

- **落点不准**：跳转只把**整段**（或整轮）`scrollIntoView({ block: 'center' })` 居中，命中句在段落中部、或段落比视口还高时就会落在屏幕外；落位后宿主的懒加载 / 图片 / 代码高亮又会改变内容高度，位置继续漂。
  现在改为按**命中的文本范围**（`document.createTreeWalker` + `Range`）对齐：滚到视口上方约 38% 处，连续测量到落点位移 ≤ 2px 才算稳定（最多 900ms），稳定后再校准一次；找不到文本范围（折叠内容、换行或全半角差异）时仍退回整块居中。只写会话滚动容器的 `scrollTop`，不再用 `scrollIntoView`，避免顺带滚动页面或外层容器。
  `__DSJ_DEBUG__ = true` 时新增 `reveal: 文本落点` 日志（`stable` / `top` / `ms`）。

### Added

- **命中那一句有独立高亮**：用 CSS Custom Highlight API（`CSS.highlights.set('dsj-match', new Highlight(range))` + `::highlight(dsj-match)` 规则）给命中的文本范围上色。只登记 Range 和一条样式规则，**不插节点、不改文字**，所以宿主 React 重渲染不会打架，也不需要撤销 DOM。原来的整段闪烁（`dsj-jump-flash`）保留，两者一起在 2 秒后撤掉；连续跳转时先撤旧的。不支持该 API 的环境（老 Chromium）静默跳过，不影响跳转。
- **长会话（上百轮）打不开那一轮**：四个原因一起修。
  1. 打开会话后原来只固定睡 120ms 就点轨道 —— 轮数多的会话首屏更慢，此时轨道还是**旧会话**的，点下去等于点错会话（于是「打开了会话却没跳到对应轮」）。改为轮询等 `[data-conversation-session]` 真的变成目标会话（最多 2.5s，超时也继续尝试）；
  2. `findRailAnchor()` 改为优先挑**属于目标会话**的刻度，`clickTurnRail()` 在点击前再确认一次会话，绝不点别的会话的轨道；
  3. 轨道估算原来硬编码「一格 10px」。长会话里轨道被压缩（可能只有 2px 一格），估算会落到轨道外面。改为用已挂载刻度的 `offsetTop` 差 / `data-index` 差**实测间距**；拿不到几何时仍退回 10px + ±200px 微调；
  4. 点的是「加载并跳转到第 N 轮」时宿主还在慢慢加载，原来 3s 等不到就回退慢路径，而慢路径第一件事是把 `scrollTop` 置 0 —— 等于把刚完成的跳转撤销。现在先给这一轮本身再加 1.2s 机会（不带原词要求），它一出现就停在那一轮并高亮；只有确实没到才回退。慢路径里点「加载更早」的节奏也从每 3 次提前到每 2 次。
- **重复结果**：同一个可见位置（同一会话、同一轮、同一角色、同一段命中片段）可能对应多个事件（编辑 / 重写后的新旧投影、重复索引），原来只按 `eventSeq` 去重，于是列表里会出现看起来完全一样的两行。现在三种归并路径（首屏、flat 追加、分组跨页）都按「可见位置」去重。**去重只在同一个会话内成立**：同一对话的多个版本分支各有自己的 `sessionId`，即便内容和片段逐字相同也**各自保留、各自成组**，不会被合并成一条；没有片段可比（或会话身份缺失）时不合并，避免误杀。
- **落到同一会话里另一个含相同关键词的地方**：原来在段落里只认**第一处**命中，段落也只挑「第一个含原词的」。现在用命中片段（snippet）的前后文作为指纹：段内多处命中挑上下文最吻合的那一处，同一轮多段则挑最吻合的段落；目标轮**完全对不上**上下文时，再在前后各 2 轮里找明显更吻合的那一处（编辑 / 重写会让轮次编号漂移）。目标轮只要有一点吻合就不去邻轮 —— 宁可不动，也不跳到别处。
- **长跳转的确认一闪就没**：原来整段闪烁和命中句高亮都只留 2 秒，后来加到 6 秒仍然嫌短。现在默认 **15 秒**，并按跳转耗时自动延长（最多再加 10 秒 = **最长 25 秒**）；CSS 闪动改成 **5 次脉冲**（约 8 秒），蓝色描边贯穿整个计时段，命中句的黄色高亮同步撤掉。
  另外加了 **watchdog**（每 600ms 一次）：宿主 React 重渲染（懒加载、展开折叠分组、流式结束）会把目标节点整个换掉，原来的 class 和 `Range` 就没了，看起来像「闪两下就停」。watchdog 发现节点不在文档里就按 (轮次 + 命中片段) 重新找回落点并重新挂上高亮；还在文档里则只补登记文字高亮（文本节点被换也能恢复）。
- **跳到同一轮另一条消息（真实案例）**：实测某会话第 4 轮里有两条 `assistant/message`（seq 1296 与 1401）。命中的是 1296，但 DSH 把更早的 assistant 事件收进了「已完成，用时 …」这个**折叠的过程分组** —— 里面的段落没有几何，永远匹配不到，于是落到了同轮**可见**的 1401 那段同样含关键词的内容上。修法：
  - 同一轮里改为取**吻合度最高**的那条消息（原来取 DOM 里第一个含关键词的）；
  - 吻合度很弱或什么都没找到时，先**展开这一轮折叠的过程分组**再找一次（`expandCollapsedTurn()`，按 `data-chat-turn` + `data-step-process` + `aria-expanded="false"` 的契约点开，已展开的不动），展开后拿到更吻合的一段才换落点。
- **「对话」范围原来把中间步骤的叙述也当正文搜**：DSH 每执行一个 step 都会写一条 `assistant/message`，只有一轮里**最后一条**是界面上显示的最终回答，中间的都被收进「已完成，用时 …」的折叠分组。搜索结果里因此会出现"看着像正文、其实没显示"的命中（上面的真实案例就是），点过去只能落到别处。现在按事件流算出**每轮最终回答的 seq 集合**（`loadDialogTexts` 里顺手算、共用同一份缓存与 `readSession`），`scope=dialog` 只保留「用户消息 + 每轮最终回答」的命中；`scope=all`（全部 + 工具）**不受影响**，中间过程与工具调用照样搜得到，跳转时由上面那条自动展开兜底。老日志没有轮次边界时不启用该过滤（向后兼容）。
- **跳不到时没有提示**：底栏提示改成三态 ——
  - 跳转超过 350ms 还没结束 → 「正在定位：第 N 轮…」（带转圈，避免用户以为点了没反应）；
  - 没跳到 → 「**没跳到第 N 轮**：<原因>」+ 重试 / 关闭；
  - 到了那一轮但没对上一句（正文里认不到原词、或页面没滚动过去）→ 「**已到第 N 轮，但没停到那一句**」+ 重试 / 关闭（黄色边框，与彻底失败区分）。
  另外 `revealRow()` 不再「滚不进去也返回成功」：滚动后没落进视口就返回 false，由上层如实提示；连会话都打不开（导航不可用 / 会话已删）也会弹出提示，不再静默什么都不发生。
- `scripts/check.mjs` 补 83 项：命中文本精确对齐、漂移后重算、拿不到文本范围时退回整块居中、空命中词不产生范围、文字高亮的登记 / 撤掉 / 不支持时静默跳过、等目标会话挂载、200 轮 / 2px 一格的压缩轨道、旧会话轨道不点、认不到原词时停在原地不回退、按可见位置去重、段内第二处命中 / 第二段命中 / 邻轮修正 / 部分吻合不改落点、确认时长（15s 起 / 25s 封顶）与提示延迟、「没跳到」与「已到但没停到那一句」的文案和配色、同一轮两条 assistant 消息且命中在折叠分组里（展开后落到那一段、不落到同轮可见的另一段、已展开时不去点）、`scope=dialog` 只保留每轮最终回答而 `scope=all` 保留中间过程、**watchdog 在节点被重渲染换掉后把高亮挂回新节点 / 到期收掉**（**528 项**）。用假 `TreeWalker`、会让几何「漂 60px」的假 `Range`、假 `CSS.highlights` 登记表、带 `offsetTop` 的虚拟轨道、带文本的假段落、带折叠头的假过程分组、带 `data.turn` 的真实事件流覆盖上述路径。

## [0.7.5] - 2026-12-02

### Fixed

- 时间线视图翻到底不显示「没有更多了」：判断条件用了 `groups.length`，而 flat 视图的命中不在 `groups` 里，导致该状态永远不出现。改为按命中总数判断。

## [Unreleased]

### Changed

- 扫描并行度：`FLAT_SCAN_BATCH` 8 → 16，`ENRICH_CONCURRENCY` 4 → 8，`SESSION_SEARCH_BATCH` 4 → 8。只是把 I/O 并行化，**不改变扫描范围与结果集**，完整性不受影响。

### Added

- `scripts/bench.ps1`：本机实测搜索耗时（冷/暖各一次）。
- `docs/GITHUB-SETUP.md`：仓库描述、Topics、Release、npm 发布的人工步骤。
- `.github/ISSUE_TEMPLATE/`：问题反馈与功能建议模板。

## [0.7.4] - 2026-12-02

### Removed

- 移除「合并重复分支结果」：分支是**被编辑过的版本**，即便命中片段相同，周围正文也不同，按片段判重会把真正不同的版本藏起来。现在每个分支始终独立返回。

## [0.7.3] - 2026-12-02

### Changed

- 分支结果**默认不再合并**：与 DeepSeek 网页版一致，不同分支即便内容逐字相同也各自返回。
- `dedupe` 改为默认 `0`；`?dedupe=1` 才按家族合并，并在结果上标注 `branchCount`。
- 面板新增「合并重复分支结果」复选框（默认不勾）。

## [0.7.2] - 2026-12-02

### Added

- 家族合并：同一对话的多个分支（编辑/重试 fork）若命中内容逐字相同，合成一条结果并标注「N 个分支」，点击进入最新分支；不同分支的独有内容仍各自出现。?dedupe=0 可关闭。

## [0.7.1] - 2026-12-02

### Added

- 范围按钮补标注：第三个从「全部」改为「**全部 + 工具**」，三个范围都加了 `title` 提示（对话＝只搜正文；标题＝只匹配标题；全部＋工具＝含折叠的工具调用与工具输出）。
- 面板上的归档开关从「和范围并排的第四个胶囊按钮」改为**独立一行的复选框「包含已归档会话」**（范围是互斥选择，归档是布尔筛选，形态不该一致）。
- 归档过滤：查询参数 `archived=exclude|include`（默认 `exclude`），面板新增「含归档 / 不含归档」开关。归档只是从侧栏隐藏，日志仍在磁盘上，因此默认显式排除归档会话。

## [0.7.0] - 2026-12-02

### Added

- **flat 视图改成按需懒扫描 + 安全水位（watermark）增量分页**：查询状态保存 `sorted` 快照、`nextIndex`、`frontier`、`buffer`、`emitted`、`seekTarget`、`deliveredKeys`、`revisions`、`scanned`、`scannedEvents`、`failed` 等字段；按 `updatedAt` 倒序每批扫描 8 个会话（批内并发 4），只有 `time > frontier` 的命中才允许发出，跨页拼接严格 `time` 单调不增（同 `time` 按 `seq` 倒序）。
- `scannedSessionsTotal`：flat 响应新增该查询状态**累计**扫描的会话数；`scannedSessions` 改为本次请求的实际扫描数。
- 自检新增「不漏（200 会话 / 120 个有命中翻到底）」「严格跨页倒序」「首页懒扫描」「安全水位（含同 time 跨会话 tie）」「小扫描预算补齐」「修订失效重建不重不漏」「缓存清空 seek + 修订重建」「换 pageSize 续页」「截断提示文案」等用例（362 → 436 项）。

### Changed

- **`maxSessions` 语义改为「单请求会话扫描预算」**，默认从 60 调到 **40**，只影响一页的延迟，不再是会漏会话的总量上限；预算耗尽返回 `hasMore:true` + `nextCursor`，后续页继续扫描。
- flat 缓存 key 改为 `(sort, q, scope, maxHits)`，不再包含 `maxSessions`/`pageSize`；flat cursor 签名也不含 `pageSize`，换页大小仍可续页（旧签名 cursor 会安全重置）。
- `truncated` 只在 `maxHits` 真正截断命中时为 `true`；不再因为「只扫了前 N 个会话」置 `true`。`totalHits` 改为「已确认可安全发出的命中数」，会随扫描推进增长。
- 已扫描会话修订变化时整份状态失效重建，并沿用 `deliveredKeys` 跳过已发出的命中，保证重建后跨页不重复。
- 客户端顶部提示去掉「会话数上限」相关文案；`truncated` 仍显示「结果可能不完整」。
- 移除 flat 的 `searchSessions` 候选预筛选（它可能漏掉排序靠后的会话，与完整性目标冲突）。

### Compatibility

- 请求参数、`hits`/`nextCursor`/`hasMore` 字段不变；flat cursor 仍是版本 4 的 `offset` 语义。
- 旧版本生成的 flat cursor 因签名格式变化会被判定为非法并重置到首屏（安全）。

## [0.6.1] - 2026-12-01

### Added

- scripts/check-dsh-contract.mjs：直接读 DSH 安装目录的 pp.asar，检查跳转依赖的 7 项 DOM/文案契约（data-conversation-scroll、data-conversation-session、data-chat-turn、utton[data-index]、	urnNavigation.jump、中文「跳转到第/加载并跳转到第」）。找不到安装目录时自动跳过，可在 CI 与无 DSH 的机器上运行。
- CI 增加该步骤（本地有 DSH 时会真正校验）。

### Changed

- 「对话」模式提速：先用一次全局搜索定位有命中的会话，再只处理这些会话；会话正文与轮次边界按会话缓存 10 分钟；flat 默认 maxSessions 从 300 降到 60（实测单次搜索约 13s → 约 1s）。

### Fixed

- 「对话」模式用用户消息和助手回复的正文复核索引结果，并从正文生成摘录。仅命中工具名称、调用参数或思考块的结果会被过滤。

## [0.6.0] - 2026-12-01

### Added

- **跳转快路径（轮次轨道）**：先点会话右侧轮次轨道（TurnNavigator）上对应的刻度（`button[data-index]` + `aria-label`「跳转到第 N 轮 / 加载并跳转到第 N 轮」，英文 `… turn N` 兜底），由 Chat 一次性加载并定位到该轮，不再从顶部逐页翻。
- `clickTurnRail(turn)`：从任一已挂载刻度向上找轨道 `scrollTop` 容器；按 `(turn-1) × 10px` 估位置并居中滚过去，等一帧后重找；仍找不到就按已挂载刻度的方向推断 ±200px 微调，最多 6 次（每次 60ms）。
- `data-index` 与轮次不稳定时，用「同时带 `data-index` 与可解析 `aria-label`」的刻度反推偏移量（`delta`），避免版本差异点到隔壁轮次。
- `window.__DSJ_DEBUG__ = true` 新增详细诊断：轨道查找次数、估算的 `scrollTop`、点中的 `aria-label`、快路径每轮轮询的 `scrollTop` 与已加载行数、最终耗时 `jump done { mode, turn, ms }`。
- 跳转失败原因写入 `jumpStore.message`，面板横幅能直接看到卡在哪一步：`未找到轮次轨道` / `轨道点击后 3s 内目标轮未出现` / `翻到底仍未找到第 N 轮`。
- 自检新增 39 项（305 → 344）：假 DOM 覆盖轨道刻度点击（中文两种文案）、`data-index` 偏移校正、轨道未渲染回落、快路径成功不写会话 `scrollTop`、点后 3s 未出现回落慢路径、微调重试、调试日志开关与失败原因文案。

### Changed

- 慢路径（逐页回溯）总超时 15s → **12s**；轮询间隔 300ms/500ms → **250ms/400ms**。
- 打开会话后的等待从 350ms 降到 **120ms**（先等视图挂载，再试轨道）。
- 快路径点击刻度后以 **100ms 间隔轮询最多 3s**；超时自动回退慢路径，不再直接判失败。
- 两条路径都记录耗时；成功时才输出 `jump done`（`mode: rail | scroll`）。

### Fixed

- **命中很旧的轮次时跳转很慢**：原实现必须从顶部把历史一页页翻出来（几十次 `scrollTop = 0` 轮询），现在先走一次轨道点击，通常一帧内就能定位。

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
