/**
 * dsh-search-jump —— Host 半边（v0.5）。
 *
 * 职责：
 * 1. 同源 JSON 路由 /search-jump/api/*；
 * 2. 两种检索：
 *    - sort=time（默认）：命中级游标分页，分两种视图（view）：
 *      · flat（默认）：按 updatedAt 倒序对会话做**按需懒扫描**，用 buffer +
 *        「安全水位 frontier」增量合并命中，严格保证跨会话全局时间倒序；每页只扫
 *        单个请求预算内的会话，翻页继续，永不因会话数硬上限漏结果；
 *      · grouped：会话按 updatedAt 倒序、会话内命中时间倒序，逐会话切页（v0.4.1 行为）；
 *    - sort=relevance：保留 v0.2 行为，searchSessions 候选顺序 + 每会话多条命中。
 * 3. scope = dialog / title / all；pageSize / perSession / scanLimit / maxEvents /
 *    maxHits / maxSessions（flat 单请求扫描预算）夹取。
 *
 * 约定：不 import 任何 DSH 内部包，只通过 ctx 服务取数据。
 */

export const name = 'dsh-search-jump'

/** webServer 提供路由，sessionQuery 提供搜索与事件读取。 */
export const inject = ['webServer', 'sessionQuery']

const PLUGIN_VERSION = '0.7.8'
const API_PREFIX = '/search-jump/api'

// 相关度模式（v0.2 兼容）的 limit。
const DEFAULT_LIMIT = 30
const MAX_LIMIT = 50

// 命中级分页。
const DEFAULT_PAGE_SIZE = 25
const MIN_PAGE_SIZE = 1
const MAX_PAGE_SIZE = 100
const DEFAULT_PER_SESSION = 20
const MIN_PER_SESSION = 1
const MAX_PER_SESSION = 50
const DEFAULT_SCAN_LIMIT = 40
const MAX_SCAN_LIMIT = 200
// 单请求最多遍历的命中事件数（searchEvents 实际返回的行数）。
const DEFAULT_MAX_EVENTS = 2000
const MAX_MAX_EVENTS = 20000

// view=flat：安全水位（watermark）增量扫描 + 偏移分片。
const DEFAULT_MAX_HITS = 2000
const MIN_MAX_HITS = 1
const MAX_MAX_HITS = 20000
// flat 的「单请求扫描预算」（会话数），只影响一页的延迟，不是完整性上限：
// 预算耗尽时返回已拿到的安全命中 + nextCursor，后续页继续从 nextIndex 扫。
// 实测「对话」模式的主要开销是逐个会话读日志复核，默认 40 约 0.6–1 秒。
const DEFAULT_MAX_SESSIONS = 40
const MIN_MAX_SESSIONS = 1
const MAX_MAX_SESSIONS = 3000
// 每批扫描的会话数；批内并发由 ENRICH_CONCURRENCY 控制。
// 纯 I/O 并行（读日志 + 校验），提高并发不改变结果集，只缩短首屏等待。
const FLAT_SCAN_BATCH = 16
// 查询级 LRU：key = (sort, q, scope, maxHits)，容量 10，TTL 5 分钟。
// pageSize 与 maxSessions（扫描预算）都不进 key：前者可随时换，后者只影响延迟。
const FLAT_CACHE_MAX = 10
const FLAT_CACHE_TTL_MS = 5 * 60 * 1000

const CURSOR_VERSION = 4
const CURSOR_MAX_CHARS = 8192
// 一页里最多记多少个“待续”会话；pageSize<=100、perSession>=1 时理论峰值 100，
// 这里留出余量并防止 cursor 膨胀。
const CURSOR_MAX_PENDING = 64

// 单会话命中列表缓存（LRU + TTL）。
const SESSION_HIT_TTL_MS = 10 * 60 * 1000
const SESSION_HIT_CACHE_MAX = 200
// dsh-session-query-sqlite 的 maxLimit 默认 100；超了会抛 SESSION_QUERY_INVALID_LIMIT。
const SESSION_HIT_FETCH_LIMIT = 100
const SESSION_HIT_FETCH_FALLBACK = 20
// 单会话最多缓存/遍历的命中数；超过时标记 truncated（不影响其它会话继续分页）。
const SESSION_HIT_MAX = 500
const SESSION_HIT_FETCH_PARALLEL = 1

// 通用。
const MAX_QUERY_CHARS = 200
const TURN_CACHE_TTL_MS = 5 * 60 * 1000
const CACHE_MAX = 500
const SESSION_SEARCH_BATCH = 8
const ENRICH_CONCURRENCY = 8
const TITLE_CHUNK_SIZE = 50

const SORT_TIME = 'time'
const SORT_RELEVANCE = 'relevance'
const VALID_SORTS = new Set([SORT_TIME, SORT_RELEVANCE])
const DEFAULT_SORT = SORT_TIME

const VIEW_FLAT = 'flat'
const VIEW_GROUPED = 'grouped'
const VALID_VIEWS = new Set([VIEW_FLAT, VIEW_GROUPED])
const DEFAULT_VIEW = VIEW_FLAT

const SCOPE_DIALOG = 'dialog'
const SCOPE_TITLE = 'title'
const SCOPE_ALL = 'all'
const VALID_SCOPES = new Set([SCOPE_DIALOG, SCOPE_TITLE, SCOPE_ALL])

/** 归档过滤：exclude（默认，不含归档）/ include（含归档）。 */
const ARCHIVED_EXCLUDE = 'exclude'
const ARCHIVED_INCLUDE = 'include'
const VALID_ARCHIVED = new Set([ARCHIVED_EXCLUDE, ARCHIVED_INCLUDE])

const DIALOG_EVENT_TYPES = ['user/message', 'assistant/message']
const TOOL_EVENT_TYPES = ['tool/call', 'tool/result', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start']
const ALL_EVENT_TYPES = [...DIALOG_EVENT_TYPES, ...TOOL_EVENT_TYPES]

/** sessionId -> { at, title, eventSeq, updatedAt }。 */
const titleCache = new Map()
/**
 * sessionId -> { at, fingerprint, hits, complete, truncated, cwd, fetchedAt }。
 * 命中列表按 (time, seq) 倒序（越新越靠前），游标偏移就是这个数组的下标。
 */
const sessionHitCache = new Map()
/**
 * flat 视图的查询级缓存状态：key -> {
 *   at, sorted, nextIndex, frontier, buffer, emitted, seekTarget, deliveredKeys,
 *   exhausted, scanned, scannedEvents, revisions, failed, truncated,
 * }。
 * - `buffer` 是已扫描会话里**尚未发出**的命中，按 compareFlatHits 全局有序；
 * - `frontier` = 下一个未扫描会话的 updatedAt（全部扫完为 -Infinity）；
 * - 只有 time > frontier 的命中才允许出页，因此跨页拼接严格单调不增。
 */
const flatCache = new Map()
/**
 * sessionId -> { at, fingerprint, texts }。
 * texts: Map<seq, { type, text }>，只含 user/assistant 消息的**正文文本块**。
 * 正文抽取只依赖会话本身，与查询词无关，因此跨查询复用；这是「对话」模式
 * 复核的主要开销来源。
 */
const dialogTextCache = new Map()
const DIALOG_TEXT_CACHE_MAX = 80
const DIALOG_TEXT_TTL_MS = 10 * 60 * 1000
/** sessionId -> { at, fingerprint, starts }。轮次边界与查询词无关，可跨查询复用。 */
const turnStartsCache = new Map()
const TURN_STARTS_CACHE_MAX = 200
const TURN_STARTS_TTL_MS = 10 * 60 * 1000

function turnStartsGet (sessionId, fingerprint) {
  const entry = turnStartsCache.get(sessionId)
  if (entry === undefined) return undefined
  if (entry.fingerprint !== fingerprint || Date.now() - entry.at >= TURN_STARTS_TTL_MS) {
    turnStartsCache.delete(sessionId)
    return undefined
  }
  turnStartsCache.delete(sessionId)
  turnStartsCache.set(sessionId, entry)
  return entry.starts
}

function turnStartsPut (sessionId, fingerprint, starts) {
  turnStartsCache.delete(sessionId)
  while (turnStartsCache.size >= TURN_STARTS_CACHE_MAX) {
    const oldest = turnStartsCache.keys().next().value
    if (oldest === undefined) break
    turnStartsCache.delete(oldest)
  }
  turnStartsCache.set(sessionId, { at: Date.now(), fingerprint, starts })
}

/* ------------------------------------------------- 会话正文文本缓存（复核用） */

/** 读正文文本缓存并刷新 LRU 顺序；指纹或 TTL 不匹配时视为未命中。 */
function dialogTextGet (sessionId, fingerprint) {
  const entry = dialogTextCache.get(sessionId)
  if (entry === undefined) return undefined
  if (entry.fingerprint !== fingerprint) return undefined
  if (Date.now() - entry.at >= DIALOG_TEXT_TTL_MS) {
    dialogTextCache.delete(sessionId)
    return undefined
  }
  dialogTextCache.delete(sessionId)
  dialogTextCache.set(sessionId, entry)
  return entry
}

/** 写正文文本缓存并淘汰最久未用的条目。 */
function dialogTextPut (sessionId, fingerprint, payload) {
  dialogTextCache.delete(sessionId)
  while (dialogTextCache.size >= DIALOG_TEXT_CACHE_MAX) {
    const oldest = dialogTextCache.keys().next().value
    if (oldest === undefined) break
    dialogTextCache.delete(oldest)
  }
  dialogTextCache.set(sessionId, { at: Date.now(), fingerprint, texts: payload.texts, answers: payload.answers })
}

/**
 * 读取一个会话的**正文**文本（排除工具调用、思考块），按 seq 建索引；
 * 同时算出**每一轮最终回答**的 seq 集合（见 `answersOf`）。
 *
 * 「对话」范围只用最终回答：DSH 每个 step 都会写一条 `assistant/message`，
 * 中间 step 的叙述会被收进「已完成，用时 …」的折叠过程分组、界面上不显示，
 * 搜出来的话用户点过去只能落到同轮别处（这就是「跳到同一会话另一个地方」的根因）。
 *
 * 结果按 (sessionId, fingerprint) 缓存 10 分钟。
 * @returns {Promise<{texts: Map, answers: (Set<number>|null)}>} answers 为 null 表示
 *   这个会话没有轮次边界（老日志），此时调用方不做过滤。
 */
async function loadDialogTexts (sessionQuery, sessionId, fingerprint) {
  const cached = dialogTextGet(sessionId, fingerprint)
  if (cached !== undefined) return cached

  const { events } = await sessionQuery.readSession(sessionId)
  const texts = new Map()
  const lastAnswerOfTurn = new Map()
  let turn = 0
  let sawTurnStart = false
  for (const event of events) {
    if (event.type === 'turn/start') {
      const value = event.data?.turn
      if (Number.isInteger(value) && value > 0) {
        turn = value
        sawTurnStart = true
      }
      continue
    }
    if (!DIALOG_EVENT_TYPES.includes(event.type)) continue
    if (event.type === 'assistant/message' && turn > 0) lastAnswerOfTurn.set(turn, event.seq)
    const blocks = event.type === 'user/message' ? event.data?.content : event.data?.message?.content
    const text = normalizeSnippet((Array.isArray(blocks) ? blocks : [])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text).join('\n'))
    if (text !== '') texts.set(event.seq, { type: event.type, text })
  }
  const answers = sawTurnStart ? new Set(lastAnswerOfTurn.values()) : null
  const payload = { texts, answers }
  dialogTextPut(sessionId, fingerprint, payload)
  return payload
}

/** 有界缓存写入。 */
function cacheSet (cache, key, value) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

/* ------------------------------------------------------- 会话命中 LRU 缓存 */

/** 读缓存并刷新 LRU 顺序。 */
function hitCacheGet (sessionId) {
  const entry = sessionHitCache.get(sessionId)
  if (entry === undefined) return undefined
  sessionHitCache.delete(sessionId)
  sessionHitCache.set(sessionId, entry)
  return entry
}

/** 写缓存并淘汰最久未用的条目。 */
function hitCachePut (sessionId, entry) {
  sessionHitCache.delete(sessionId)
  while (sessionHitCache.size >= SESSION_HIT_CACHE_MAX) {
    const oldest = sessionHitCache.keys().next().value
    if (oldest === undefined) break
    sessionHitCache.delete(oldest)
  }
  sessionHitCache.set(sessionId, entry)
}

/** 清空所有进程内缓存（自检用，也便于宿主热重载后回到干净状态）。 */
function clearCaches () {
  sessionHitCache.clear()
  flatCache.clear()
  dialogTextCache.clear()
  titleCache.clear()
}

/* --------------------------------------------------------- flat 查询级缓存 */

/** 读 flat 缓存并刷新 LRU 顺序。 */
function flatCacheGet (key) {
  const entry = flatCache.get(key)
  if (entry === undefined) return undefined
  flatCache.delete(key)
  flatCache.set(key, entry)
  return entry
}

/** 写 flat 缓存并淘汰最久未用的条目。 */
function flatCachePut (key, entry) {
  flatCache.delete(key)
  while (flatCache.size >= FLAT_CACHE_MAX) {
    const oldest = flatCache.keys().next().value
    if (oldest === undefined) break
    flatCache.delete(oldest)
  }
  flatCache.set(key, entry)
}

/** flat 缓存 key：查询/范围/命中上限相同即共用一份增量扫描状态。 */
function flatCacheKey (options) {
  return JSON.stringify([options.sort, options.query, options.scope, options.maxHits])
}

/** 汇总哈希（FNV-1a 32 位）：把每个会话的 id + 修订拼起来算一个指纹。 */
function hashText (text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** 把参与扫描的会话 id + 修订汇总成一个稳定指纹。 */
function flatFingerprint (sessionIds, revisions) {
  const parts = []
  for (const sessionId of sessionIds) parts.push(`${sessionId}:${revisions.get(sessionId) ?? ''}`)
  return `${sessionIds.length}#${hashText(parts.join('|'))}`
}

/* -------------------------------------------------------------- 基础工具 */

/** 写 JSON 响应。 */
function writeJson (res, status, body) {
  let text
  try {
    text = JSON.stringify(body)
  } catch {
    text = JSON.stringify({ ok: false, error: { message: '响应序列化失败' } })
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(text)
}

function errorMessage (error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return String(error)
  } catch {
    return '未知错误'
  }
}

function errorCode (error) {
  return typeof error?.code === 'string' ? error.code : ''
}

function clampInteger (raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value)) return fallback
  const integer = Math.trunc(value)
  if (integer < min) return min
  return Math.min(integer, max)
}

/** relevance 模式的 limit。 */
function parseLimit (raw) {
  return clampInteger(raw, DEFAULT_LIMIT, 1, MAX_LIMIT)
}

/** 命中级分页：每页命中条数。 */
function parsePageSize (raw) {
  return clampInteger(raw, DEFAULT_PAGE_SIZE, MIN_PAGE_SIZE, MAX_PAGE_SIZE)
}

/** 单次请求最多扫描的会话数。 */
function parseScanLimit (raw) {
  return clampInteger(raw, DEFAULT_SCAN_LIMIT, 1, MAX_SCAN_LIMIT)
}

/** 单次请求内单会话最多返回的命中数。 */
function parsePerSession (raw) {
  return clampInteger(raw, DEFAULT_PER_SESSION, MIN_PER_SESSION, MAX_PER_SESSION)
}

/** 单次请求最多遍历的命中事件数。 */
function parseMaxEvents (raw) {
  return clampInteger(raw, DEFAULT_MAX_EVENTS, 1, MAX_MAX_EVENTS)
}

/** flat 视图单次构建的命中总数上限。 */
function parseMaxHits (raw) {
  return clampInteger(raw, DEFAULT_MAX_HITS, MIN_MAX_HITS, MAX_MAX_HITS)
}

/** flat 视图单次请求的会话扫描预算（不影响最终完整性）。 */
function parseMaxSessions (raw) {
  return clampInteger(raw, DEFAULT_MAX_SESSIONS, MIN_MAX_SESSIONS, MAX_MAX_SESSIONS)
}

function parseScope (raw) {
  if (raw === null || raw === undefined) return SCOPE_DIALOG
  return VALID_SCOPES.has(raw) ? raw : SCOPE_DIALOG
}

function parseSort (raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_SORT
  return VALID_SORTS.has(raw) ? raw : DEFAULT_SORT
}

function parseView (raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_VIEW
  return VALID_VIEWS.has(raw) ? raw : DEFAULT_VIEW
}

function normalizeSnippet (value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim()
}

function normalizeText (value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

function roleOf (type) {
  if (type === 'user/message') return 'user'
  if (type === 'assistant/message') return 'assistant'
  if (type === 'session/title') return 'title'
  return typeof type === 'string' && type !== '' ? type : 'unknown'
}

function eventFiltersForScope (scope) {
  return [
    { kind: 'type', values: scope === SCOPE_ALL ? ALL_EVENT_TYPES : DIALOG_EVENT_TYPES },
    { kind: 'surface', values: ['current'] },
  ]
}

/** 读取当前轮次边界，避免把新增消息映射到缓存中的末轮。 */
async function loadTurnStarts (sessionQuery, sessionId, fingerprint) {
  const cached = turnStartsGet(sessionId, fingerprint)
  if (cached !== undefined) return cached
  const { events } = await sessionQuery.readSession(sessionId)
  const starts = []
  for (const event of events) {
    if (event?.type === 'turn/start' && Number.isFinite(event.seq)) {
      const turn = event.data?.turn
      starts.push({ seq: event.seq, turn: Number.isInteger(turn) && turn > 0 ? turn : starts.length + 1 })
    }
  }
  turnStartsPut(sessionId, fingerprint, starts)
  return starts
}

function turnAt (starts, seq) {
  if (!Number.isFinite(seq) || starts.length === 0) return 0
  let low = 0
  let high = starts.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (starts[middle].seq <= seq) low = middle + 1
    else high = middle
  }
  return starts[low - 1]?.turn ?? 0
}

async function mapLimit (items, limit, callback) {
  const results = new Array(items.length)
  if (items.length === 0) return results
  let cursor = 0
  const workerCount = Math.max(1, Math.min(limit, items.length))
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await callback(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/** 批量读取标题详情；带 5 分钟缓存。 */
async function collectTitles (sessionQuery, sessionIds) {
  const titles = new Map()
  if (sessionIds.length === 0) return titles

  const now = Date.now()
  const missing = []
  for (const sessionId of new Set(sessionIds)) {
    const cached = titleCache.get(sessionId)
    if (cached !== undefined && now - cached.at < TURN_CACHE_TTL_MS) {
      titles.set(sessionId, {
        title: cached.title,
        eventSeq: cached.eventSeq,
        updatedAt: cached.updatedAt,
      })
    } else {
      missing.push(sessionId)
    }
  }
  if (missing.length === 0) return titles
  if (typeof sessionQuery.readTitleSnapshots !== 'function') return titles

  try {
    const observations = await sessionQuery.readTitleSnapshots(missing)
    for (const observation of observations) {
      if (observation === null || typeof observation !== 'object') continue
      if (observation.status !== 'fulfilled') continue
      const snapshot = observation.value?.title
      const title = typeof snapshot?.title === 'string' ? snapshot.title.trim() : ''
      const detail = {
        title,
        eventSeq: Number.isFinite(snapshot?.eventSeq) ? snapshot.eventSeq : 0,
        updatedAt: Number.isFinite(snapshot?.updatedAt) ? snapshot.updatedAt : 0,
      }
      cacheSet(titleCache, observation.sessionId, { at: now, ...detail })
      titles.set(observation.sessionId, detail)
    }
  } catch (error) {
    console.warn(`[dsh-search-jump] 读取会话标题失败：${errorMessage(error)}`)
  }
  return titles
}

async function collectTitlesChunked (sessionQuery, sessionIds) {
  const titles = new Map()
  const unique = [...new Set(sessionIds)]
  for (let start = 0; start < unique.length; start += TITLE_CHUNK_SIZE) {
    const part = await collectTitles(sessionQuery, unique.slice(start, start + TITLE_CHUNK_SIZE))
    for (const [sessionId, detail] of part) titles.set(sessionId, detail)
  }
  return titles
}

/* ---------------------------------------------------------------- 时间序工具 */

/**
 * 会话 updatedAt：优先读 live Session 的 sessionListMetadata 投影，
 * 冷会话读 projection cache；都没有时退回 header.createdAt。
 * 这与 sidebar 会话列表的 updatedAt 口径一致。
 */
function makeUpdatedAtResolver (ctx) {
  let loaded = false
  let liveStore
  let projections
  let projectionCache

  return function resolveUpdatedAt (header) {
    const createdAt = Number.isFinite(header?.createdAt) ? header.createdAt : 0
    if (!loaded) {
      loaded = true
      try {
        if (typeof ctx.get === 'function') {
          liveStore = ctx.get('sessions')
          projections = ctx.get('sessionProjections')
          projectionCache = ctx.get('sessionProjectionCache')
        }
      } catch {
        liveStore = undefined
        projections = undefined
        projectionCache = undefined
      }
    }

    try {
      const live = liveStore?.get?.(header.id)
      if (live !== undefined) {
// DSH 0.3.0-rc.4 起（0.4.0-rc.1 仍保留）：优先用 getProjections；旧宿主才回退到已弃用的 snapshot。
        const block = typeof projections?.getProjections === 'function'
          ? projections.getProjections(live, ['sessionListMetadata'])
          : typeof projections?.snapshot === 'function'
            ? projections.snapshot(live, ['sessionListMetadata'])
            : undefined
        const value = block?.values?.sessionListMetadata?.lastPromptAt
        if (Number.isFinite(value)) return Math.max(createdAt, value)
      }
    } catch {
      /* 投影读取失败时退回缓存/createdAt */
    }

    try {
// DSH 0.3.0-rc.4 起已删除 sessionProjectionCache.cachedSnapshot（0.4.0-rc.1 亦然）；
      // 冷会话的零 I/O 读取改由 sessionProjections.getProjectionsFromCache 提供。
      // 旧宿主没有新方法时保留 cachedSnapshot 回退，不缩小 engines.dsh 的下限。
      const block = typeof projections?.getProjectionsFromCache === 'function'
        ? projections.getProjectionsFromCache(header, ['sessionListMetadata'])
        : projectionCache?.cachedSnapshot?.(header, ['sessionListMetadata'])
      const value = block?.values?.sessionListMetadata?.lastPromptAt
      if (Number.isFinite(value)) return Math.max(createdAt, value)
    } catch {
      /* 缓存缺失时退回 createdAt */
    }
    return createdAt
  }
}

/**
 * 会话的“廉价修订指纹”：updatedAt + createdAt + 可用性 + live Session 上能读到的
 * 数字修订字段（长度/序号等）。任一变化就让命中缓存失效。
 * 只做只读探测，读不到就当 0，不影响主流程。
 */
function makeRevisionResolver (ctx) {
  let loaded = false
  let liveStore

  return function resolveRevision (header, updatedAt) {
    if (!loaded) {
      loaded = true
      try {
        liveStore = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
      } catch {
        liveStore = undefined
      }
    }

    let liveMark = 0
    try {
      const live = liveStore?.get?.(header.id)
      if (live !== undefined && live !== null) {
        // 只读标量字段，避免触碰可能很重的日志结构。
        for (const key of ['revision', 'eventCount', 'length', 'seq', 'lastSeq', 'updatedAt']) {
          const value = live[key]
          if (Number.isFinite(value)) {
            liveMark = value
            break
          }
        }
      }
    } catch {
      liveMark = 0
    }

    return [
      header.id,
      Number.isFinite(updatedAt) ? updatedAt : 0,
      Number.isFinite(header.createdAt) ? header.createdAt : 0,
      liveMark,
    ].join('|')
  }
}

/** 按 updatedAt 倒序、同时间按 id 升序，返回带 updatedAt 的列表。 */
function sortSessionsByUpdatedAt (records, resolveUpdatedAt) {
  const items = []
  for (const record of records) {
    if (record === null || typeof record !== 'object') continue
    const header = record.header
    if (header === null || typeof header !== 'object' || typeof header.id !== 'string') continue
    items.push({ record, updatedAt: resolveUpdatedAt(header) })
  }
  items.sort((left, right) => (
    right.updatedAt - left.updatedAt ||
    left.record.header.id.localeCompare(right.record.header.id)
  ))
  return items
}

/* ------------------------------------------------------------------ cursor */

/**
 * cursor 签名：查询/范围/视图/分页参数一变就从头开始。
 * - flat：`(sort, q, scope, view)`——offset 是全局已发出命中计数，与 pageSize 无关；
 * - grouped：`(sort, q, scope, pageSize, perSession)`——带锚点与会话内偏移。
 */
function cursorSignature (options) {
  if (options.view === VIEW_FLAT) {
    // 刻意不含 pageSize/maxSessions：它们不改变偏移语义，换值也应能续页。
    return JSON.stringify([options.sort, options.query, options.scope, VIEW_FLAT])
  }
  return JSON.stringify([
    options.sort,
    options.query,
    options.scope,
    VIEW_GROUPED,
    options.pageSize,
    options.perSession,
  ])
}

function encodeCursor (payload) {
  try {
    const text = JSON.stringify({ v: CURSOR_VERSION, ...payload })
    if (text.length > CURSOR_MAX_CHARS) return null
    const encoded = Buffer.from(text, 'utf8').toString('base64url')
    if (encoded.length > CURSOR_MAX_CHARS) return null
    return encoded
  } catch {
    return null
  }
}

function decodeCursor (raw) {
  if (typeof raw !== 'string' || raw === '' || raw.length > CURSOR_MAX_CHARS) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    if (parsed.v !== CURSOR_VERSION) return null
    if (typeof parsed.sig !== 'string') return null
    if (parsed.view === VIEW_FLAT) {
      if (!Number.isSafeInteger(parsed.offset) || parsed.offset < 0) return null
      return { view: VIEW_FLAT, sig: parsed.sig, offset: parsed.offset }
    }
    if (parsed.view !== VIEW_GROUPED) return null
    const anchor = parsed.anchor
    if (anchor === null || typeof anchor !== 'object') return null
    if (typeof anchor.id !== 'string' || anchor.id === '') return null
    if (!Number.isFinite(anchor.updatedAt) || !Number.isFinite(anchor.index)) return null
    const rawPending = parsed.pending
    if (rawPending !== undefined && rawPending !== null && !Array.isArray(rawPending)) return null
    const pending = []
    for (const entry of rawPending ?? []) {
      if (!Array.isArray(entry) || entry.length !== 2) return null
      const [sessionId, offset] = entry
      if (typeof sessionId !== 'string' || sessionId === '') return null
      if (!Number.isFinite(offset) || offset <= 0) return null
      pending.push([sessionId, Math.trunc(offset)])
    }
    if (pending.length > CURSOR_MAX_PENDING) return null
    return {
      view: VIEW_GROUPED,
      sig: parsed.sig,
      anchor: {
        id: anchor.id,
        updatedAt: Math.trunc(anchor.updatedAt),
        index: Math.max(0, Math.trunc(anchor.index)),
      },
      pending,
    }
  } catch {
    return null
  }
}

/**
 * 定位 cursor 锚点：优先按 id 在当前列表中定位；会话被删时按
 * updatedAt 找第一条更旧的记录；再不行退回记录的 index。
 */
function positionOfAnchor (sorted, anchor) {
  const byId = sorted.findIndex((item) => item.record.header.id === anchor.id)
  if (byId >= 0) return byId
  const byTime = sorted.findIndex((item) => (
    item.updatedAt < anchor.updatedAt ||
    (item.updatedAt === anchor.updatedAt && item.record.header.id.localeCompare(anchor.id) > 0)
  ))
  if (byTime >= 0) return byTime
  if (Number.isFinite(anchor.index)) {
    return Math.min(Math.max(Math.trunc(anchor.index), 0), sorted.length)
  }
  return 0
}

/* ---------------------------------------------------- 单会话命中列表与缓存 */

/** 把 searchEvents 的一条 item 归一成对外命中结构。 */
function toHit (sessionId, item) {
  if (item === null || typeof item !== 'object') return null
  return {
    sessionId,
    eventSeq: Number.isFinite(item.seq) ? item.seq : 0,
    turn: 0,
    role: roleOf(item.type),
    snippet: normalizeSnippet(item.snippet),
    time: Number.isFinite(item.time) ? item.time : 0,
  }
}

/** 命中去重（同一会话内 seq 唯一）并按事件时间倒序（同时间按 seq 倒序）。 */
function normalizeHits (sessionId, items) {
  const seen = new Set()
  const hits = []
  for (const item of items) {
    const hit = toHit(sessionId, item)
    if (hit === null) continue
    const key = `${hit.eventSeq}:${hit.role}`
    if (seen.has(key)) continue
    seen.add(key)
    hits.push(hit)
  }
  // 时间序 = 越新越靠前；同一毫秒内按 seq 倒序，保证顺序确定。
  hits.sort((left, right) => (right.time - left.time) || (right.eventSeq - left.eventSeq))
  return hits
}

function isInvalidLimitError (error) {
  const code = errorCode(error)
  if (code === 'SESSION_QUERY_INVALID_LIMIT') return true
  const message = errorMessage(error)
  return /SESSION_QUERY_INVALID_LIMIT|limit must be an integer/i.test(message)
}

function isStaleCursorError (error) {
  const code = errorCode(error)
  if (code === 'SESSION_QUERY_STALE_CURSOR' || code === 'SESSION_QUERY_INVALID_CURSOR') return true
  const message = errorMessage(error)
  return /SESSION_QUERY_STALE_CURSOR|SESSION_QUERY_INVALID_CURSOR|stale cursor/i.test(message)
}

/**
 * 用一个固定 limit 沿 provider cursor 把该会话的命中翻页读完。
 *
 * 为什么必须读完整列表：searchEvents 返回的是**相关度**顺序
 * （match_count、document_length、time DESC、seq DESC），而本插件承诺组内按
 * 事件时间**倒序**。只有拿到整份列表、本地按 (time desc, seq desc) 排序后，
 * 游标偏移才是“时间序第 K 条”，翻页才能既倒序又不重不漏。
 */
async function fetchSessionHitListWithLimit (sessionQuery, options, limit) {
  // DSH indexes tool-call blocks inside assistant messages under the message's seq.
  // Verify candidates against text blocks and build excerpts from those blocks alone.
  const needle = normalizeText(options.query)
  let texts
  let answers
  function verifyDialogHit (item) {
    const entry = texts?.get(item?.seq)
    if (!entry || entry.type !== item.type || !DIALOG_EVENT_TYPES.includes(entry.type)) return null
    // 「对话」只认每轮的**最终回答**：中间 step 的叙述不显示，搜出来也点不过去。
    if (entry.type === 'assistant/message' && answers !== null && answers !== undefined
      && answers.has(item.seq) === false) return null
    const text = entry.text
    const at = text.toLowerCase().indexOf(needle)
    if (at < 0) return null
    const start = Math.max(0, at - 80)
    const end = Math.min(text.length, at + needle.length + 120)
    const snippet = (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
    return { ...item, snippet }
  }

  const pageBudget = Math.max(1, Math.ceil(SESSION_HIT_MAX / limit))
  const collected = []
  let cursor
  let complete = false
  let staleRetries = 0
  let pages = 0
  let fetched = 0
  let cwd = ''
  const target = options.target ?? SESSION_HIT_MAX

  while (pages < pageBudget && fetched < SESSION_HIT_MAX && collected.length < target) {
    let page
    const request = {
      sessionId: options.sessionId,
      query: options.query,
      filters: options.eventFilters,
      limit,
    }
    if (cursor !== undefined) request.cursor = cursor
    try {
      page = await sessionQuery.searchEvents(request)
    } catch (error) {
      if (isStaleCursorError(error) && pages > 0 && staleRetries < 1) {
        // 索引代际在翻页途中变了：从头重读一次，避免把残缺列表当成完整列表。
        staleRetries += 1
        collected.length = 0
        texts = undefined
        fetched = 0
        cursor = undefined
        pages = 0
        continue
      }
      throw error
    }
    pages += 1
    const header = page?.session
    if (typeof header?.cwd === 'string' && header.cwd !== '') cwd = header.cwd
    const items = Array.isArray(page?.items) ? page.items : []
    fetched += items.length
    if (options.scope === SCOPE_DIALOG && items.length > 0 && texts === undefined) {
      const loaded = await loadDialogTexts(sessionQuery, options.sessionId, options.fingerprint)
      texts = loaded.texts
      answers = loaded.answers
    }
    for (const item of items) {
      const hit = options.scope === SCOPE_DIALOG ? verifyDialogHit(item) : item
      if (hit !== null) collected.push(hit)
      if (collected.length >= target) break
    }
    const next = page?.nextCursor
    if (items.length === 0 || typeof next !== 'string' || next === '') {
      complete = true
      break
    }
    cursor = next
  }

  return {
    hits: options.target === undefined
      ? normalizeHits(options.sessionId, collected)
      : toGroupHits(options.sessionId, collected, target),
    complete,
    truncated: complete !== true,
    cwd,
    fetched,
  }
}

/** 按 [100, 20] 试探 limit；后端 maxLimit 较小时自动降级。 */
async function fetchSessionHitList (sessionQuery, options) {
  let lastError
  for (const limit of [SESSION_HIT_FETCH_LIMIT, SESSION_HIT_FETCH_FALLBACK]) {
    try {
      return await fetchSessionHitListWithLimit(sessionQuery, options, limit)
    } catch (error) {
      lastError = error
      if (isInvalidLimitError(error) === false) throw error
    }
  }
  throw lastError
}

/**
 * 取一个会话的命中列表：命中缓存则 0 次 searchEvents，否则读全量后按
 * (time, seq) 排序写回缓存。
 */
async function collectSessionHits (ctx, options) {
  const sessionId = options.sessionId
  const now = Date.now()
  const cached = hitCacheGet(sessionId)
  if (
    cached !== undefined &&
    cached.fingerprint === options.fingerprint &&
    cached.query === options.query && cached.scope === options.scope &&
    now - cached.at < SESSION_HIT_TTL_MS
  ) {
    return {
      hits: cached.hits,
      complete: cached.complete,
      truncated: cached.truncated,
      cwd: cached.cwd,
      fetched: 0,
      cached: true,
    }
  }

  const list = await fetchSessionHitList(ctx.sessionQuery, {
    sessionId,
    query: options.query,
    eventFilters: options.eventFilters,
    scope: options.scope,
    fingerprint: options.fingerprint,
  })
  hitCachePut(sessionId, {
    at: now,
    query: options.query,
    scope: options.scope,
    fingerprint: options.fingerprint,
    hits: list.hits,
    complete: list.complete,
    truncated: list.truncated,
    cwd: list.cwd,
  })
  if (list.truncated) {
    console.warn(
      `[dsh-search-jump] 会话 ${sessionId} 命中数超过 ${SESSION_HIT_MAX} 条，本次只返回时间序前 ${list.hits.length} 条。`,
    )
  }
  return { ...list, cached: false }
}

/** 标题范围：一个会话最多 1 条命中，命中列表是“0 或 1 条”。 */
function titleHitsFor (detail, needle, fallbackTime) {
  if (detail === undefined || detail.title === '') {
    return { hits: [], complete: true, truncated: false, cwd: '', fetched: 0, cached: false }
  }
  if (normalizeText(detail.title).includes(needle) === false) {
    return { hits: [], complete: true, truncated: false, cwd: '', fetched: 0, cached: false }
  }
  const time = detail.updatedAt > 0 ? detail.updatedAt : fallbackTime
  return {
    hits: [{
      sessionId: '',
      title: detail.title,
      eventSeq: detail.eventSeq,
      turn: 0,
      role: 'title',
      snippet: detail.title,
      time,
    }],
    complete: true,
    truncated: false,
    cwd: '',
    fetched: 0,
    cached: false,
  }
}

/* ------------------------------------------------------------ 命中级分页 */

/**
 * sort=time：命中级游标分页。
 *
 * 排序：会话之间按 updatedAt 倒序；会话内部按命中时间倒序（同 time 按 seq 倒序），
 * 即整个结果列表“越新越靠前”，往下滑拿到的是更早的命中。
 *
 * 不变式：对同一组 q/scope/sort/pageSize/perSession，反复跟随 nextCursor
 * 直至 hasMore=false，得到的命中并集等于全集且没有重复。
 *
 * cursor 记录：
 * - 锚点（最早未读完的会话：id / updatedAt / 列表下标）；
 * - 从锚点起、每个“本次只返回了一部分”的会话已返回的命中偏移
 *   （偏移是对**倒序**命中列表的下标：已返回最新的一批，续页从更旧的那些继续）。
 */
/**
 * 读取当前归档会话集合；拿不到注册表时返回 null（表示不过滤）。
 * 归档只是从侧栏隐藏，日志仍在磁盘上，所以默认要显式排除。
 */
function archivedIdSet (ctx) {
  try {
    const registry = ctx.get('workspaceRegistry')
    const ids = registry?.archivedSessionIds
    return Array.isArray(ids) ? new Set(ids) : null
  } catch (error) {
    return null
  }
}

/** 按 archived 选项过滤会话记录：exclude（默认）剔除归档，include 保留全部。 */
function filterArchived (ctx, records, archivedMode) {
  const rows = Array.isArray(records) ? records : []
  if (archivedMode === ARCHIVED_INCLUDE) return rows
  const archived = archivedIdSet(ctx)
  if (archived === null || archived.size === 0) return rows
  return rows.filter((record) => {
    const id = record?.header?.id
    return typeof id === 'string' && archived.has(id) === false
  })
}

async function searchTime (ctx, options) {
  const records = filterArchived(ctx, await ctx.sessionQuery.listSessions(), options.archived)
  const resolveUpdatedAt = makeUpdatedAtResolver(ctx)
  const resolveRevision = makeRevisionResolver(ctx)
  const sorted = sortSessionsByUpdatedAt(Array.isArray(records) ? records : [], resolveUpdatedAt)
  const signature = cursorSignature(options)

  let reset = options.cursorReset === true
  const pending = new Map()
  let startIndex = 0

  if (options.cursor !== null && options.cursor !== undefined && reset !== true) {
    if (options.cursor.view !== VIEW_GROUPED || options.cursor.sig !== signature) {
      reset = true
    } else {
      startIndex = positionOfAnchor(sorted, options.cursor.anchor)
      const indexById = new Map()
      sorted.forEach((item, index) => indexById.set(item.record.header.id, index))
      for (const [sessionId, offset] of options.cursor.pending) {
        const index = indexById.get(sessionId)
        // 已删除 / 已排到锚点之前的会话直接丢弃（它们在原页里已读完）。
        if (index === undefined || index < startIndex) continue
        pending.set(sessionId, offset)
      }
    }
  }
  if (startIndex > sorted.length) startIndex = sorted.length

  // 标题范围要为整个扫描窗口批量取标题（不查 FTS）。
  const windowEnd = Math.min(sorted.length, startIndex + options.scanLimit)
  const windowTitles = options.scope === SCOPE_TITLE
    ? await collectTitlesChunked(
        ctx.sessionQuery,
        sorted.slice(startIndex, windowEnd).map((item) => item.record.header.id),
      )
    : null
  const needle = normalizeText(options.query)
  const eventFilters = options.scope === SCOPE_TITLE ? null : eventFiltersForScope(options.scope)

  const groups = []
  // 从“上一次没读完的会话”开始带上偏移；读完就删，所以 cursor 不会无限膨胀。
  const nextPending = new Map(pending)
  let produced = 0
  let examined = 0
  let scannedEvents = 0
  let budget = options.maxEvents
  let index = startIndex

  while (index < sorted.length) {
    if (produced >= options.pageSize) break
    if (examined >= options.scanLimit) break
    if (budget <= 0) break

    const item = sorted[index]
    const header = item.record.header
    const sessionId = header.id
    // 只有“新增待续会话”会撑大 cursor；锚点会话本身永远可以继续处理。
    if (nextPending.size >= CURSOR_MAX_PENDING && nextPending.has(sessionId) === false) break

    let collected
    try {
      if (options.scope === SCOPE_TITLE) {
        collected = titleHitsFor(windowTitles?.get(sessionId), needle, item.updatedAt)
        collected.hits = collected.hits.map((hit) => ({ ...hit, sessionId }))
      } else {
        collected = await collectSessionHits(ctx, {
          sessionId,
          query: options.query,
          eventFilters,
          scope: options.scope,
          fingerprint: resolveRevision(header, item.updatedAt),
        })
        budget -= collected.fetched
        scannedEvents += collected.fetched
      }
    } catch (error) {
      // 单个会话失败不拖垮整页：跳过并继续。
      // 同时清掉它的待续偏移，否则下一页会再次卡在同一个会话上（死循环）。
      console.warn(`[dsh-search-jump] 会话 ${sessionId} 内搜索失败：${errorMessage(error)}`)
      nextPending.delete(sessionId)
      index += 1
      examined += 1
      continue
    }

    examined += 1
    const offset = pending.get(sessionId) ?? 0
    const room = options.pageSize - produced
    const available = collected.hits.length
    const remainingInSession = Math.max(0, available - offset)
    const take = Math.min(options.perSession, room, remainingInSession)

    if (take > 0) {
      const slice = collected.hits.slice(offset, offset + take).map((hit) => ({ ...hit }))
      produced += take
      groups.push({
        sessionId,
        title: '',
        cwd: collected.cwd !== '' ? collected.cwd : (typeof header.cwd === 'string' ? header.cwd : ''),
        bestRank: groups.length,
        bestTime: item.updatedAt,
        updatedAt: item.updatedAt,
        hits: slice,
        ...(collected.complete === true && available > 0 ? { hitTotal: available } : {}),
        ...(collected.truncated === true ? { hitTruncated: true } : {}),
      })
    }

    const consumed = offset + take
    if (consumed < available) {
      // 该会话还有没返回的命中：记偏移，下一页从这里继续。
      nextPending.set(sessionId, consumed)
    } else {
      // 该会话已读完（或本来就没命中）：移除待续偏移。
      nextPending.delete(sessionId)
    }

    index += 1
  }

  // 组内补标题与轮次；顺序沿用缓存里的 (time desc, seq desc)，这里不再重排。
  if (groups.length > 0) {
    const titles = options.scope === SCOPE_TITLE
      ? windowTitles
      : await collectTitlesChunked(ctx.sessionQuery, groups.map((group) => group.sessionId))
    await mapLimit(groups, ENRICH_CONCURRENCY, async (group) => {
      group.title = titles?.get(group.sessionId)?.title ?? ''
      if (options.scope === SCOPE_TITLE) {
        group.hits = group.hits.map((hit) => ({ ...hit, title: group.title }))
        return group
      }
      let starts = []
      try {
        starts = await loadTurnStarts(ctx.sessionQuery, group.sessionId, undefined)
      } catch (error) {
        console.warn(`[dsh-search-jump] 计算会话 ${group.sessionId} 的轮次失败：${errorMessage(error)}`)
      }
      group.hits = group.hits.map((hit) => ({
        ...hit,
        turn: Math.max(1, turnAt(starts, hit.eventSeq)),
        title: group.title,
      }))
      return group
    })
  }

  // 计算续页锚点：最早一个还有未返回命中的会话，否则就是下一个未扫描的会话。
  const indexById = new Map()
  sorted.forEach((entry, at) => indexById.set(entry.record.header.id, at))
  for (const sessionId of [...nextPending.keys()]) {
    // 列表在本请求内是稳定的；不存在的（理论上不会发生）直接丢弃。
    if (indexById.has(sessionId) === false) nextPending.delete(sessionId)
  }
  let resumeIndex = index
  for (const sessionId of nextPending.keys()) {
    const at = indexById.get(sessionId)
    if (at === undefined) continue
    if (at < resumeIndex) resumeIndex = at
  }
  if (resumeIndex > sorted.length) resumeIndex = sorted.length

  const hasPending = nextPending.size > 0
  const hasMoreRaw = hasPending || resumeIndex < sorted.length
  let nextCursor = null
  if (hasMoreRaw) {
    const anchorIndex = Math.min(resumeIndex, sorted.length - 1)
    const anchorItem = sorted[anchorIndex]
    if (anchorItem !== undefined) {
      nextCursor = encodeCursor({
        sig: signature,
        view: VIEW_GROUPED,
        anchor: {
          id: anchorItem.record.header.id,
          updatedAt: anchorItem.updatedAt,
          index: anchorIndex,
        },
        pending: [...nextPending.entries()].slice(0, CURSOR_MAX_PENDING),
      })
    }
  }

  const hits = groups.flatMap((group) => group.hits)
  return {
    groups,
    hits,
    nextCursor,
    hasMore: hasMoreRaw && nextCursor !== null,
    scanned: examined,
    scannedEvents,
    cursorReset: reset === true,
  }
}

/* --------------------------------------- flat：安全水位增量扫描 + 偏移切片 */

/**
 * flat 视图的全局排序：time 倒序 → seq 倒序 → sessionId 升序。
 * 这就是“时间线”顺序，跨会话也严格单调不增。
 */
function compareFlatHits (left, right) {
  if (right.time !== left.time) return right.time - left.time
  if (right.eventSeq !== left.eventSeq) return right.eventSeq - left.eventSeq
  if (left.sessionId === right.sessionId) return 0
  return left.sessionId < right.sessionId ? -1 : 1
}

/** 命中身份键：重建状态时用它跳过「上一份状态已经发给客户端」的命中。 */
function flatHitKey (hit) {
  return `${hit.sessionId}\u0000${hit.eventSeq}\u0000${hit.role}`
}

/**
 * 新建一份 flat 增量扫描状态。
 *
 * seed 可选：
 * - `deliveredKeys`：上一份状态已经发出的命中（修订失效重建时沿用，保证不重复）；
 * - `emitted`：随 deliveredKeys 一起沿用的“已发出条数”；
 * - `seekTarget`：缓存被清空后带 cursor 请求时，要跳过的前 N 条安全命中。
 */
function createFlatState (sorted, seed) {
  const initial = seed ?? {}
  return {
    at: Date.now(),
    sorted,
    nextIndex: 0,
    // 安全水位：下一个未扫描会话的 updatedAt。一条命中只有 time 严格大于它，
    // 才可能排在所有未扫描会话的命中之前（同 time 还要比 seq，见下文）。
    frontier: sorted.length > 0 ? sorted[0].updatedAt : -Infinity,
    buffer: [],
    emitted: Number.isSafeInteger(initial.emitted) ? initial.emitted : 0,
    seekTarget: Number.isSafeInteger(initial.seekTarget) ? initial.seekTarget : 0,
    deliveredKeys: initial.deliveredKeys instanceof Set ? initial.deliveredKeys : new Set(),
    exhausted: sorted.length === 0,
    scanned: 0,
    scannedEvents: 0,
    revisions: new Map(),
    failed: 0,
    truncated: false,
  }
}

/**
 * buffer 里允许出页的安全前缀长度。
 *
 * 注意用的是**严格大于** frontier：未扫描会话的命中 time ≤ 自己的 updatedAt ≤
 * frontier，若当前命中的 time 恰好等于 frontier，未扫描会话里完全可能有一条同
 * time 但 seq 更大的命中排在它前面。为了连“同 time 按 seq 倒序”都不破，等水位
 * 降下去（或全部扫完）再发。
 */
function flatSafeCount (state) {
  if (state.exhausted === true) return state.buffer.length
  let count = 0
  while (count < state.buffer.length && state.buffer[count].time > state.frontier) count += 1
  return count
}

/**
 * 扫描一批会话（最多 FLAT_SCAN_BATCH 个、预算内），把命中并入 buffer。
 * 批内并发 ENRICH_CONCURRENCY；单个会话失败只跳过它，不拖垮整页。
 */
async function scanFlatBatch (ctx, state, options, budget, resolveRevision) {
  const remaining = state.sorted.length - state.nextIndex
  const size = Math.min(FLAT_SCAN_BATCH, budget, remaining)
  if (size <= 0) {
    state.exhausted = state.nextIndex >= state.sorted.length
    state.frontier = state.exhausted ? -Infinity : state.sorted[state.nextIndex].updatedAt
    return { scanned: 0, scannedEvents: 0 }
  }

  const batch = state.sorted.slice(state.nextIndex, state.nextIndex + size)
  const needle = normalizeText(options.query)
  const eventFilters = options.scope === SCOPE_TITLE ? null : eventFiltersForScope(options.scope)
  // 标题范围只读本批会话的标题快照；避免为整份会话列表预先取标题。
  const titles = options.scope === SCOPE_TITLE
    ? await collectTitlesChunked(ctx.sessionQuery, batch.map((item) => item.record.header.id))
    : null

  const results = await mapLimit(batch, Math.min(ENRICH_CONCURRENCY, size), async (item) => {
    const header = item.record.header
    const sessionId = header.id
    const revision = resolveRevision(header, item.updatedAt)
    try {
      if (options.scope === SCOPE_TITLE) {
        const titleHit = titleHitsFor(titles?.get(sessionId), needle, item.updatedAt)
        // 标题命中按**会话 updatedAt** 排进同一个 buffer。
        return {
          sessionId,
          revision,
          fetched: 0,
          hits: titleHit.hits.map((hit) => ({ ...hit, sessionId, time: item.updatedAt })),
        }
      }
      const sessionHits = await collectSessionHits(ctx, {
        sessionId,
        query: options.query,
        eventFilters,
        scope: options.scope,
        fingerprint: revision,
      })
      return { sessionId, revision, fetched: sessionHits.fetched, hits: sessionHits.hits }
    } catch (error) {
      // 单个会话失败：跳过它，但整页/整条时间线仍可用。状态照常前进，
      // 否则下一页会卡在同一个失败会话上（死循环）。
      console.warn(`[dsh-search-jump] 会话 ${sessionId} 内搜索失败：${errorMessage(error)}`)
      return { sessionId, revision, fetched: 0, hits: [], failed: true }
    }
  })

  let scanned = 0
  let scannedEvents = 0
  for (const result of results) {
    scanned += 1
    state.scanned += 1
    state.scannedEvents += result.fetched
    scannedEvents += result.fetched
    if (result.failed === true) state.failed += 1
    state.revisions.set(result.sessionId, result.revision)
    for (const hit of result.hits) {
      const normalized = { ...hit, sessionId: result.sessionId, title: '', turn: 0 }
      // 修订失效重建后，已经发过的命中不再进 buffer，避免跨页重复。
      if (state.deliveredKeys.has(flatHitKey(normalized))) continue
      state.buffer.push(normalized)
    }
  }

  state.buffer.sort(compareFlatHits)
  state.nextIndex += size
  state.exhausted = state.nextIndex >= state.sorted.length
  state.frontier = state.exhausted ? -Infinity : state.sorted[state.nextIndex].updatedAt
  return { scanned, scannedEvents }
}

/**
 * 在单请求扫描预算内推进状态，取出**安全且未发出**的至多 pageSize 条命中。
 *
 * 循环：先从 buffer 安全前缀出页 → 不够就再扫一批 → 水位下降后旧 buffer 里的
 * 命中自动变成安全。预算耗尽或扫完即返回；nextIndex/frontier 留在状态里给下一页。
 */
async function advanceFlatState (ctx, state, options, resolveRevision) {
  const hits = []
  let budget = options.maxSessions
  let scanned = 0
  let scannedEvents = 0
  let hitCapReached = false

  for (;;) {
    while (hits.length < options.pageSize) {
      if (flatSafeCount(state) <= 0) break
      // 缓存被清空后带 cursor：先把前 N 条安全命中“消费”掉，不发给客户端。
      // 它们已经在上一次状态里发过，记进 deliveredKeys，后续重建才不会重复。
      if (state.emitted < state.seekTarget) {
        const consumed = state.buffer.shift()
        state.emitted += 1
        state.deliveredKeys.add(flatHitKey(consumed))
        continue
      }
      if (state.emitted >= options.maxHits) {
        hitCapReached = true
        break
      }
      const hit = state.buffer.shift()
      hits.push(hit)
      state.emitted += 1
      state.deliveredKeys.add(flatHitKey(hit))
    }

    if (hits.length >= options.pageSize) break
    if (hitCapReached) break
    if (state.emitted >= options.maxHits) {
      // 命中上限已到：只有确实还有命中/会话没发时才叫“截断”。
      if (flatSafeCount(state) > 0 || state.exhausted !== true) hitCapReached = true
      break
    }
    if (state.exhausted === true) break
    if (budget <= 0) break

    const result = await scanFlatBatch(ctx, state, options, budget, resolveRevision)
    scanned += result.scanned
    scannedEvents += result.scannedEvents
    budget -= result.scanned
    if (result.scanned === 0) break
  }

  if (state.emitted >= options.maxHits &&
    (flatSafeCount(state) > 0 || state.exhausted !== true)) {
    state.truncated = true
  }

  return { hits, scanned, scannedEvents }
}


/** 出页时补标题与轮次（只有本页涉及的会话，避免全量 listEvents）。 */
async function enrichFlatSlice (ctx, slice, scope, revisions) {
  if (slice.length === 0) return []
  const sessionIds = [...new Set(slice.map((hit) => hit.sessionId))]
  const titles = scope === SCOPE_TITLE ? null : await collectTitlesChunked(ctx.sessionQuery, sessionIds)
  const startsById = new Map()
  if (scope !== SCOPE_TITLE && slice.some((hit) => hit.role !== 'title')) {
    await mapLimit(sessionIds, ENRICH_CONCURRENCY, async (sessionId) => {
      try {
        startsById.set(sessionId, await loadTurnStarts(ctx.sessionQuery, sessionId, revisions?.get(sessionId)))
      } catch (error) {
        console.warn(`[dsh-search-jump] 计算会话 ${sessionId} 的轮次失败：${errorMessage(error)}`)
      }
    })
  }

  return slice.map((hit) => {
    const detail = titles?.get(hit.sessionId)
    const title = typeof hit.title === 'string' && hit.title !== ''
      ? hit.title
      : (detail?.title ?? '')
    const starts = startsById.get(hit.sessionId) ?? []
    return {
      sessionId: hit.sessionId,
      title,
      eventSeq: hit.eventSeq,
      turn: hit.role === 'title' ? 0 : Math.max(1, turnAt(starts, hit.eventSeq)),
      role: hit.role,
      snippet: hit.snippet,
      time: hit.time,
    }
  })
}

/**
 * view=flat：安全水位增量扫描 + 偏移分页。
 *
 * - 首次请求：从 updatedAt 最新的会话开始按批扫描，边扫边发出安全命中；
 * - 后续请求：复用状态里的 nextIndex/buffer/frontier/revisions，不重复扫描；
 * - `maxSessions` 只是**单请求扫描预算**：即使一页没凑满，也只返回 cursor，
 *   下一页继续，不会因为会话数上限漏掉任何会话；
 * - 已扫描会话的修订变化 → 整份状态失效重建，并沿用已发出的命中键，
 *   保证重建后跨页不重复；
 * - 缓存被清空（LRU/进程重启）后带 cursor：从头重建并消费前 offset 条安全命中，
 *   再继续出页；offset 越过全部命中时安全重置（cursorReset）。
 */
async function searchFlat (ctx, options) {
  const signature = cursorSignature(options)
  const cacheKey = flatCacheKey(options)
  let reset = options.cursorReset === true
  let offset = 0
  let hasCursor = false
  if (options.cursor !== null && options.cursor !== undefined) {
    if (reset !== true && options.cursor.view === VIEW_FLAT && options.cursor.sig === signature) {
      offset = options.cursor.offset
      hasCursor = true
    } else {
      // 签名/视图不符或 cursor 非法：回到首屏。
      reset = true
    }
  }

  const records = filterArchived(ctx, await ctx.sessionQuery.listSessions(), options.archived)
  const resolveUpdatedAt = makeUpdatedAtResolver(ctx)
  const resolveRevision = makeRevisionResolver(ctx)
  const sorted = sortSessionsByUpdatedAt(Array.isArray(records) ? records : [], resolveUpdatedAt)
  const byId = new Map(sorted.map((item) => [item.record.header.id, item]))

  let entry = flatCacheGet(cacheKey)
  let seeded = null

  if (entry !== undefined) {
    // 有会话读取失败的这份状态不继续复用：下一页带着 deliveredKeys 重建，
    // 既重试失败会话，又不会把已经发出的命中再发一遍。
    let valid = Date.now() - entry.at < FLAT_CACHE_TTL_MS && entry.failed === 0
    if (valid) {
      // 任一已扫描会话的修订变化 / 消失 → 整份状态失效重建。
      for (const [sessionId, revision] of entry.revisions) {
        const item = byId.get(sessionId)
        if (item === undefined ||
          resolveRevision(item.record.header, item.updatedAt) !== revision) {
          valid = false
          break
        }
      }
    }
    if (valid !== true) {
      // 重建时沿用“已发给客户端”的命中键，避免跨页重复。
      seeded = { deliveredKeys: entry.deliveredKeys, emitted: entry.emitted }
      entry = undefined
    }
  }

  // 无 cursor 的首屏（或签名变化）必须从头开始：状态无法回退已发出的命中。
  if (entry !== undefined && hasCursor !== true) entry = undefined

  if (entry !== undefined) {
    const expected = Math.max(entry.emitted, entry.seekTarget)
    if (offset !== expected) {
      if (offset > expected) {
        // 客户端比状态走得更远（例如状态来自更早的 cache）：按偏移继续追赶。
        entry.seekTarget = offset
      } else {
        // 客户端回退到更早的页：状态无法回退，重建后按偏移切片。
        seeded = null
        entry = undefined
      }
    }
  }

  if (entry === undefined) {
    let seed = null
    if (seeded !== null && hasCursor && offset >= seeded.emitted) {
      seed = {
        deliveredKeys: seeded.deliveredKeys,
        emitted: seeded.emitted,
        seekTarget: offset > seeded.emitted ? offset : 0,
      }
    } else if (hasCursor && offset > 0) {
      // 缓存被清空/过期：从头重建，先消费前 offset 条安全命中。
      seed = { seekTarget: offset }
    }
    entry = createFlatState(sorted, seed)
  }

  const outcome = await advanceFlatState(ctx, entry, options, resolveRevision)
  entry.at = Date.now()

  // offset 越过全部命中（常见于会话被删/查询结果变短）：通知客户端重置。
  if (entry.exhausted === true && entry.emitted < entry.seekTarget &&
    outcome.hits.length === 0) {
    flatCache.delete(cacheKey)
    return {
      view: VIEW_FLAT,
      truncated: false,
      scannedSessions: outcome.scanned,
      scannedSessionsTotal: entry.scanned,
      totalHits: 0,
      totalSessions: sorted.length,
      scanned: outcome.scanned,
      scannedEvents: outcome.scannedEvents,
      hits: [],
      total: 0,
      nextCursor: null,
      hasMore: false,
      cursorReset: true,
    }
  }

  flatCachePut(cacheKey, entry)

  const safeRemaining = flatSafeCount(entry)
  const moreKnown = safeRemaining > 0 || entry.exhausted !== true
  const truncated = entry.truncated === true && entry.emitted >= options.maxHits
  const hasMoreRaw = moreKnown && truncated !== true
  const totalHits = Math.min(options.maxHits, entry.emitted + safeRemaining)
  const cursorOffset = Math.max(entry.emitted, entry.seekTarget)
  const nextCursor = hasMoreRaw
    ? encodeCursor({ sig: signature, view: VIEW_FLAT, offset: cursorOffset })
    : null
  const hits = await enrichFlatSlice(ctx, outcome.hits, options.scope, entry.revisions)

  return {
    view: VIEW_FLAT,
    truncated,
    scannedSessions: outcome.scanned,
    scannedSessionsTotal: entry.scanned,
    totalHits,
    totalSessions: sorted.length,
    scanned: outcome.scanned,
    scannedEvents: outcome.scannedEvents,
    hits,
    total: hits.length,
    nextCursor,
    hasMore: hasMoreRaw && nextCursor !== null,
    cursorReset: reset,
  }
}

/* -------------------------------------------------------------- 相关度模式 */

/** 把 searchEvents 的 items 整理成组内条目。 */
function toGroupHits (sessionId, items, perSession) {
  const hits = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    hits.push({
      sessionId,
      eventSeq: Number.isFinite(item.seq) ? item.seq : 0,
      turn: 0,
      role: roleOf(item.type),
      snippet: normalizeSnippet(item.snippet),
      time: Number.isFinite(item.time) ? item.time : 0,
    })
    if (hits.length >= perSession) break
  }
  return hits
}

/** 补轮次并按 turn 升序（相关度模式）。 */
async function enrichGroup (sessionQuery, group) {
  let starts = []
  try {
    starts = await loadTurnStarts(sessionQuery, group.sessionId)
  } catch (error) {
    console.warn(`[dsh-search-jump] 计算会话 ${group.sessionId} 的轮次失败：${errorMessage(error)}`)
  }
  group.hits = group.hits.map((hit) => ({
    ...hit,
    turn: Math.max(1, turnAt(starts, hit.eventSeq)),
  })).sort((left, right) => (
    left.turn - right.turn || left.eventSeq - right.eventSeq
  ))
  return group
}

/**
 * dialog / all：searchSessions 候选顺序，再逐会话 searchEvents 取多条命中。
 */
async function searchDialogs (ctx, query, limit, perSession, scope) {
  const eventFilters = eventFiltersForScope(scope)
  const candidateLimit = Math.min(100, Math.max(limit + 8, Math.ceil(limit / perSession) + 8))

  const page = await ctx.sessionQuery.searchSessions({
    query,
    eventFilters,
    limit: candidateLimit,
  })
  const candidates = Array.isArray(page?.items) ? page.items : []

  const rawGroups = []
  let collected = 0
  for (let start = 0; start < candidates.length && collected < limit; start += SESSION_SEARCH_BATCH) {
    const batch = candidates.slice(start, start + SESSION_SEARCH_BATCH)
    const results = await Promise.all(batch.map(async (candidate, offset) => {
      const sessionId = typeof candidate?.header?.id === 'string' ? candidate.header.id : ''
      if (sessionId === '') return null
      try {
        const eventPage = scope === SCOPE_DIALOG
          ? await fetchSessionHitListWithLimit(ctx.sessionQuery, {
            sessionId, query, eventFilters, scope, target: perSession,
          }, perSession)
          : await ctx.sessionQuery.searchEvents({ sessionId, query, filters: eventFilters, limit: perSession })
        return { candidate, eventPage, rank: start + offset, sessionId }
      } catch (error) {
        console.warn(`[dsh-search-jump] 会话 ${sessionId} 内搜索失败：${errorMessage(error)}`)
        return null
      }
    }))

    for (const result of results) {
      if (result === null) continue
      const items = Array.isArray(result.eventPage?.items) ? result.eventPage.items : []
      const hits = result.eventPage.hits ?? toGroupHits(result.sessionId, items, perSession)
      if (hits.length === 0) continue
      const header = result.eventPage?.session ?? result.candidate?.header ?? {}
      rawGroups.push({
        sessionId: result.sessionId,
        title: '',
        cwd: result.eventPage.cwd || (typeof header.cwd === 'string' ? header.cwd : ''),
        bestRank: result.rank,
        bestTime: hits.reduce((latest, hit) => Math.max(latest, hit.time), 0),
        hits,
      })
      collected += hits.length
      if (collected >= limit) break
    }
  }

  let remaining = limit
  const groups = []
  for (const group of rawGroups) {
    if (remaining <= 0) break
    const keep = group.hits.slice(0, Math.min(group.hits.length, remaining))
    if (keep.length === 0) continue
    groups.push({ ...group, hits: keep })
    remaining -= keep.length
  }

  const titles = await collectTitlesChunked(ctx.sessionQuery, groups.map((group) => group.sessionId))
  await mapLimit(groups, ENRICH_CONCURRENCY, async (group) => {
    group.title = titles.get(group.sessionId)?.title ?? ''
    await enrichGroup(ctx.sessionQuery, group)
    group.hits = group.hits.map((hit) => ({ ...hit, title: group.title }))
    return group
  })

  return { groups, hits: groups.flatMap((group) => group.hits) }
}

/** title：不查 FTS，按 listSessions 顺序 + 标题包含匹配（v0.2 行为）。 */
async function searchTitles (ctx, query, limit, archivedMode) {
  const records = filterArchived(ctx, await ctx.sessionQuery.listSessions(), archivedMode)
  const rows = Array.isArray(records) ? records : []
  const needle = normalizeText(query)
  const groups = []

  for (let start = 0; start < rows.length && groups.length < limit; start += TITLE_CHUNK_SIZE) {
    const chunk = rows.slice(start, start + TITLE_CHUNK_SIZE)
    const sessionIds = chunk
      .map((record) => (typeof record?.header?.id === 'string' ? record.header.id : ''))
      .filter((id) => id !== '')
    const titles = await collectTitles(ctx.sessionQuery, sessionIds)
    for (const record of chunk) {
      if (groups.length >= limit) break
      const sessionId = typeof record?.header?.id === 'string' ? record.header.id : ''
      if (sessionId === '') continue
      const detail = titles.get(sessionId)
      if (detail === undefined || detail.title === '') continue
      if (!normalizeText(detail.title).includes(needle)) continue

      const time = detail.updatedAt > 0
        ? detail.updatedAt
        : (Number.isFinite(record.header.createdAt) ? record.header.createdAt : 0)
      groups.push({
        sessionId,
        title: detail.title,
        cwd: typeof record.header.cwd === 'string' ? record.header.cwd : '',
        bestRank: groups.length,
        bestTime: time,
        hits: [{
          sessionId,
          title: detail.title,
          eventSeq: detail.eventSeq,
          turn: 0,
          role: 'title',
          snippet: detail.title,
          time,
        }],
      })
    }
  }

  return { groups, hits: groups.flatMap((group) => group.hits) }
}

/** 执行一次搜索。 */
async function search (ctx, options) {
  if (options.sort === SORT_RELEVANCE) {
    const result = options.scope === SCOPE_TITLE
      ? await searchTitles(ctx, options.query, options.limit, options.archived)
      : await searchDialogs(ctx, options.query, options.limit, options.perSession, options.scope)
    const hadCursor = options.cursor !== null && options.cursor !== undefined
    return {
      ...result,
      sort: SORT_RELEVANCE,
      // 相关度模式不受 view 影响：始终返回分组结构。
      view: VIEW_GROUPED,
      nextCursor: null,
      hasMore: false,
      scanned: 0,
      scannedEvents: 0,
      // 相关度模式不分页：带了 cursor 就等于“被重置到首屏”。
      cursorReset: hadCursor || options.cursorReset === true,
    }
  }
  if (options.view === VIEW_FLAT) {
    return { ...(await searchFlat(ctx, options)), sort: SORT_TIME }
  }
  return { ...(await searchTime(ctx, options)), sort: SORT_TIME, view: VIEW_GROUPED }
}

function readQuery (url) {
  const raw = url.searchParams.get('q') ?? url.searchParams.get('query') ?? ''
  return raw.trim().slice(0, MAX_QUERY_CHARS)
}

/** 跨站请求防护。 */
function rejectCrossSite (req) {
  try {
    const headers = req !== null && typeof req === 'object' && req.headers !== null && typeof req.headers === 'object'
      ? req.headers
      : {}
    const fetchSite = headers['sec-fetch-site']
    if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') return true

    const origin = headers.origin
    if (typeof origin !== 'string' || origin === '' || origin === 'null') return false
    if (origin.toLowerCase().startsWith('file:')) return false
    let originUrl
    try {
      originUrl = new URL(origin)
    } catch {
      return true
    }

    const host = headers.host
    if (typeof host !== 'string' || host === '') return false
    return originUrl.host !== host
  } catch {
    return false
  }
}

/** health 载荷（自检与排障共用）。 */
function healthPayload (ctx) {
  return {
    ok: true,
    service: 'dsh-search-jump',
    version: PLUGIN_VERSION,
    sessionQuery: typeof ctx.sessionQuery?.searchSessions === 'function',
    scopes: [...VALID_SCOPES],
    sorts: [...VALID_SORTS],
    views: [...VALID_VIEWS],
    defaultSort: DEFAULT_SORT,
    defaultView: DEFAULT_VIEW,
    defaultPageSize: DEFAULT_PAGE_SIZE,
    defaultPerSession: DEFAULT_PER_SESSION,
    defaultScanLimit: DEFAULT_SCAN_LIMIT,
    defaultMaxEvents: DEFAULT_MAX_EVENTS,
    defaultMaxHits: DEFAULT_MAX_HITS,
    defaultMaxSessions: DEFAULT_MAX_SESSIONS,
    maxPageSize: MAX_PAGE_SIZE,
    maxPerSession: MAX_PER_SESSION,
    maxMaxHits: MAX_MAX_HITS,
    maxMaxSessions: MAX_MAX_SESSIONS,
    maxSessionHits: SESSION_HIT_MAX,
    sessionHitCache: {
      capacity: SESSION_HIT_CACHE_MAX,
      ttlMs: SESSION_HIT_TTL_MS,
      size: sessionHitCache.size,
    },
    flatCache: {
      capacity: FLAT_CACHE_MAX,
      ttlMs: FLAT_CACHE_TTL_MS,
      size: flatCache.size,
    },
    paging: 'hit',
  }
}

/** 路由总入口。 */
async function handleRequest (ctx, req, res) {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writeJson(res, 405, { ok: false, error: { message: '只支持 GET' } })
      return
    }
    if (rejectCrossSite(req)) {
      writeJson(res, 403, { ok: false, error: { message: 'forbidden' } })
      return
    }

    let url
    try {
      url = new URL(req.url ?? '/', 'http://dsh.internal')
    } catch (error) {
      writeJson(res, 400, { ok: false, error: { message: `请求 URL 非法：${errorMessage(error)}` } })
      return
    }

    if (url.pathname === `${API_PREFIX}/health`) {
      writeJson(res, 200, healthPayload(ctx))
      return
    }

    if (url.pathname !== `${API_PREFIX}/search`) {
      writeJson(res, 404, { ok: false, error: { message: `未知接口：${url.pathname}` } })
      return
    }

    const query = readQuery(url)
    const scope = parseScope(url.searchParams.get('scope'))
    const sort = parseSort(url.searchParams.get('sort'))
    const view = parseView(url.searchParams.get('view'))
    const perSession = parsePerSession(url.searchParams.get('perSession'))
    const pageSize = parsePageSize(url.searchParams.get('pageSize'))
    const scanLimit = parseScanLimit(url.searchParams.get('scanLimit'))
    const maxEvents = parseMaxEvents(url.searchParams.get('maxEvents'))
    const maxHits = parseMaxHits(url.searchParams.get('maxHits'))
    const maxSessions = parseMaxSessions(url.searchParams.get('maxSessions'))
    const rawArchived = url.searchParams.get('archived')
    const archived = VALID_ARCHIVED.has(rawArchived) ? rawArchived : ARCHIVED_EXCLUDE
    const limit = parseLimit(url.searchParams.get('limit'))
    const rawCursor = url.searchParams.get('cursor') ?? ''
    const decodedCursor = decodeCursor(rawCursor)
    const cursorReset = rawCursor !== '' && decodedCursor === null
    const cursor = cursorReset ? null : decodedCursor
    const effectiveView = sort === SORT_RELEVANCE ? VIEW_GROUPED : view

    if (query === '') {
      writeJson(res, 200, {
        ok: true,
        query: '',
        scope,
        sort,
        view: effectiveView,
        limit,
        pageSize,
        scanLimit,
        maxEvents,
        maxHits,
        maxSessions,
        perSession,
        archived,
        total: 0,
        ...(effectiveView === VIEW_FLAT
          ? {
              truncated: false,
              hits: [],
              scannedSessions: 0,
              scannedSessionsTotal: 0,
              totalHits: 0,
              totalSessions: 0,
            }
          : { groups: [], hits: [] }),
        nextCursor: null,
        hasMore: false,
        scanned: 0,
        scannedEvents: 0,
        cursorReset,
      })
      return
    }

    try {
      const result = await search(ctx, {
        query,
        scope,
        sort,
        view,
        limit,
        pageSize,
        scanLimit,
        maxEvents,
        maxHits,
        maxSessions,
        perSession,
        archived,
        cursor,
        cursorReset,
      })
      const payload = {
        ok: true,
        query,
        scope,
        sort,
        view: result.view ?? VIEW_GROUPED,
        limit,
        pageSize,
        scanLimit,
        maxEvents,
        maxHits,
        maxSessions,
        perSession,
        archived,
        total: result.hits.length,
        hits: result.hits,
        nextCursor: result.nextCursor ?? null,
        hasMore: result.hasMore === true,
        scanned: Number.isFinite(result.scanned) ? result.scanned : 0,
        scannedEvents: Number.isFinite(result.scannedEvents) ? result.scannedEvents : 0,
        cursorReset: result.cursorReset === true,
      }
      if (payload.view === VIEW_FLAT) {
        // flat 不返回 groups。
        payload.truncated = result.truncated === true
        payload.scannedSessions = Number.isFinite(result.scannedSessions) ? result.scannedSessions : 0
        payload.scannedSessionsTotal = Number.isFinite(result.scannedSessionsTotal)
          ? result.scannedSessionsTotal
          : payload.scannedSessions
        payload.totalHits = Number.isFinite(result.totalHits) ? result.totalHits : 0
        payload.totalSessions = Number.isFinite(result.totalSessions) ? result.totalSessions : 0
      } else {
        payload.groups = result.groups ?? []
      }
      writeJson(res, 200, payload)
    } catch (error) {
      writeJson(res, 200, {
        ok: false,
        error: {
          message: errorMessage(error),
          code: typeof error?.code === 'string' ? error.code : undefined,
        },
      })
    }
  } catch (error) {
    try {
      writeJson(res, 500, { ok: false, error: { message: errorMessage(error) } })
    } catch {
      try { res.destroy?.() } catch {}
    }
  }
}

/**
 * 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply (ctx) {
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: (req, res) => handleRequest(ctx, req, res),
    }),
    'dsh-search-jump: search API',
  )
}

/**
 * 仅给 scripts/check.mjs 用的内部视图（不参与 DSH 生命周期）：
 * 常量、cursor 编解码、锚点定位、LRU 读写、缓存清理。
 */
export const __test = {
  constants: {
    pluginVersion: PLUGIN_VERSION,
    cursorVersion: CURSOR_VERSION,
    cursorMaxChars: CURSOR_MAX_CHARS,
    cursorMaxPending: CURSOR_MAX_PENDING,
    defaultPageSize: DEFAULT_PAGE_SIZE,
    maxPageSize: MAX_PAGE_SIZE,
    defaultPerSession: DEFAULT_PER_SESSION,
    maxPerSession: MAX_PER_SESSION,
    defaultScanLimit: DEFAULT_SCAN_LIMIT,
    maxScanLimit: MAX_SCAN_LIMIT,
    defaultMaxEvents: DEFAULT_MAX_EVENTS,
    maxMaxEvents: MAX_MAX_EVENTS,
    defaultView: DEFAULT_VIEW,
    views: [...VALID_VIEWS],
    defaultMaxHits: DEFAULT_MAX_HITS,
    maxMaxHits: MAX_MAX_HITS,
    defaultMaxSessions: DEFAULT_MAX_SESSIONS,
    maxMaxSessions: MAX_MAX_SESSIONS,
    flatScanBatch: FLAT_SCAN_BATCH,
    flatCacheMax: FLAT_CACHE_MAX,
    flatCacheTtlMs: FLAT_CACHE_TTL_MS,
    sessionHitTtlMs: SESSION_HIT_TTL_MS,
    sessionHitCacheMax: SESSION_HIT_CACHE_MAX,
    sessionHitMax: SESSION_HIT_MAX,
    sessionHitFetchLimit: SESSION_HIT_FETCH_LIMIT,
    sessionHitFetchFallback: SESSION_HIT_FETCH_FALLBACK,
    sessionHitFetchParallel: SESSION_HIT_FETCH_PARALLEL,
  },
  clearCaches,
  sessionHitCache,
  cacheGet: hitCacheGet,
  cachePut: hitCachePut,
  flatCache,
  flatCacheGet,
  flatCachePut,
  flatCacheKey,
  flatFingerprint,
  compareFlatHits,
  encodeCursor,
  decodeCursor,
  positionOfAnchor,
  cursorSignature,
  normalizeHits,
  healthPayload,
}
