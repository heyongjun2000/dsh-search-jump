/**
 * dsh-search-jump —— Host 半边（v0.5）。
 *
 * 职责：
 * 1. 同源 JSON 路由 /search-jump/api/*；
 * 2. 两种检索：
 *    - sort=time（默认）：命中级游标分页，分两种视图（view）：
 *      · flat（默认）：先扫一遍时间序会话列表，把所有命中合并成**一个全局数组**并按
 *        (time desc, seq desc, sessionId) 排序后缓存，再按偏移切片返回——保证跨会话
 *        全局严格时间倒序；后续页纯内存切片，不再扫会话；
 *      · grouped：会话按 updatedAt 倒序、会话内命中时间倒序，逐会话切页（v0.4.1 行为）；
 *    - sort=relevance：保留 v0.2 行为，searchSessions 候选顺序 + 每会话多条命中。
 * 3. scope = dialog / title / all；pageSize / perSession / scanLimit / maxEvents /
 *    maxHits / maxSessions 夹取。
 *
 * 约定：不 import 任何 DSH 内部包，只通过 ctx 服务取数据。
 */

export const name = 'dsh-search-jump'

/** webServer 提供路由，sessionQuery 提供搜索与事件读取。 */
export const inject = ['webServer', 'sessionQuery']

const PLUGIN_VERSION = '0.6.1'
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

// view=flat：整份结果缓存 + 分片。
const DEFAULT_MAX_HITS = 2000
const MIN_MAX_HITS = 1
const MAX_MAX_HITS = 20000
// 默认只扫 60 个候选会话：实测「对话」模式的主要开销是逐个会话读日志复核，
// 300 个会话要 10 秒以上，60 个约 1 秒。需要更全的结果可以显式传 maxSessions。
const DEFAULT_MAX_SESSIONS = 60
const MIN_MAX_SESSIONS = 1
const MAX_MAX_SESSIONS = 3000
// 首次扫描时每批并行处理的会话数（后端会串行化查询，这里只做流水线）。
const FLAT_SCAN_BATCH = 4
// 查询级 LRU：key = (sort, q, scope, maxHits, maxSessions)，容量 10，TTL 5 分钟。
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
const SESSION_SEARCH_BATCH = 4
const ENRICH_CONCURRENCY = 4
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
 * flat 视图的查询级缓存：key -> {
 *   at, sessionIds, revisions, fingerprint, hits, truncated,
 *   scanned, scannedEvents, totalSessions, failed,
 * }。
 * hits 是**全局已排序**的命中数组（title/turn 留空，出页时再补），分页直接切片。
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
  return entry.texts
}

/** 写正文文本缓存并淘汰最久未用的条目。 */
function dialogTextPut (sessionId, fingerprint, texts) {
  dialogTextCache.delete(sessionId)
  while (dialogTextCache.size >= DIALOG_TEXT_CACHE_MAX) {
    const oldest = dialogTextCache.keys().next().value
    if (oldest === undefined) break
    dialogTextCache.delete(oldest)
  }
  dialogTextCache.set(sessionId, { at: Date.now(), fingerprint, texts })
}

/**
 * 读取一个会话的**正文**文本（排除工具调用、思考块），按 seq 建索引。
 * 结果按 (sessionId, fingerprint) 缓存 10 分钟。
 */
async function loadDialogTexts (sessionQuery, sessionId, fingerprint) {
  const cached = dialogTextGet(sessionId, fingerprint)
  if (cached !== undefined) return cached

  const { events } = await sessionQuery.readSession(sessionId)
  const texts = new Map()
  for (const event of events) {
    if (!DIALOG_EVENT_TYPES.includes(event.type)) continue
    const blocks = event.type === 'user/message' ? event.data?.content : event.data?.message?.content
    const text = normalizeSnippet((Array.isArray(blocks) ? blocks : [])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text).join('\n'))
    if (text !== '') texts.set(event.seq, { type: event.type, text })
  }
  dialogTextPut(sessionId, fingerprint, texts)
  return texts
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

/** flat 缓存 key：同一组查询/范围/上限共用一份整份结果。 */
function flatCacheKey (options) {
  return JSON.stringify([options.sort, options.query, options.scope, options.maxHits, options.maxSessions])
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

/** flat 视图单次构建扫描的会话数上限。 */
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
      if (live !== undefined && typeof projections?.snapshot === 'function') {
        const block = projections.snapshot(live, ['sessionListMetadata'])
        const value = block?.values?.sessionListMetadata?.lastPromptAt
        if (Number.isFinite(value)) return Math.max(createdAt, value)
      }
    } catch {
      /* 投影读取失败时退回缓存/createdAt */
    }

    try {
      const block = projectionCache?.cachedSnapshot?.(header, ['sessionListMetadata'])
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
 * - flat：`(sort, q, scope, view, pageSize)`——偏移就是整份结果数组的下标；
 * - grouped：`(sort, q, scope, pageSize, perSession)`——带锚点与会话内偏移。
 */
function cursorSignature (options) {
  if (options.view === VIEW_FLAT) {
    return JSON.stringify([options.sort, options.query, options.scope, VIEW_FLAT, options.pageSize])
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
  function verifyDialogHit (item) {
    const entry = texts?.get(item?.seq)
    if (!entry || entry.type !== item.type || !DIALOG_EVENT_TYPES.includes(entry.type)) return null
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
      texts = await loadDialogTexts(sessionQuery, options.sessionId, options.fingerprint)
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
async function searchTime (ctx, options) {
  const records = await ctx.sessionQuery.listSessions()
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

/* ------------------------------------------------- flat：整份结果 + 偏移切片 */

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

/**
 * 首次构建 flat 结果：按 updatedAt 倒序扫会话 → 取每个会话的命中 → 合并成
 * 一个全局数组并排序。
 *
 * 触顶规则：扫描会话数达到 maxSessions、或命中数达到 maxHits 就停手，
 * 并在响应里标记 truncated（客户端据此提示“结果可能不完整”）。
 */
async function buildFlatResult (ctx, options, sorted, resolveRevision) {
  const startedAt = Date.now()
  const sessions = sorted.slice(0, Math.min(sorted.length, options.maxSessions))
  const titles = options.scope === SCOPE_TITLE
    ? await collectTitlesChunked(ctx.sessionQuery, sessions.map((item) => item.record.header.id))
    : null
  const needle = normalizeText(options.query)
  const eventFilters = options.scope === SCOPE_TITLE ? null : eventFiltersForScope(options.scope)

  // 先用一次全局搜索定位「有命中的会话」，避免对整份会话列表逐个 searchEvents。
  // 这把首批请求从「会话数 × 单次查询」压到「1 + 命中会话数」。
  let candidateIds = null
  if (options.scope !== SCOPE_TITLE) {
    try {
      const page = await ctx.sessionQuery.searchSessions({
        query: options.query,
        eventFilters,
        limit: Math.max(1, Math.min(options.maxSessions, 200)),
      })
      const items = Array.isArray(page?.items) ? page.items : []
      candidateIds = new Set(items
        .map((item) => (typeof item?.header?.id === 'string' ? item.header.id : ''))
        .filter((id) => id !== ''))
    } catch (error) {
      console.warn(`[dsh-search-jump] 候选会话搜索失败，退回全量扫描：${errorMessage(error)}`)
    }
  }
  const scanList = candidateIds === null
    ? sessions
    : sessions.filter((item) => candidateIds.has(item.record.header.id))

  const collected = []
  const sessionIds = []
  const revisions = new Map()
  let scanned = 0
  let scannedEvents = 0
  let failed = 0
  let capped = false
  let index = 0

  while (index < scanList.length) {
    const batch = scanList.slice(index, index + FLAT_SCAN_BATCH)
    const results = await Promise.all(batch.map(async (item) => {
      const header = item.record.header
      const sessionId = header.id
      const revision = resolveRevision(header, item.updatedAt)
      try {
        if (options.scope === SCOPE_TITLE) {
          const titleHit = titleHitsFor(titles?.get(sessionId), needle, item.updatedAt)
          // 标题命中按**会话 updatedAt** 排进同一个数组。
          return {
            item,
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
        return {
          item,
          sessionId,
          revision,
          fetched: sessionHits.fetched,
          hits: sessionHits.hits,
        }
      } catch (error) {
        // 单个会话失败：跳过它，但整份结果仍可使用；同时标记 failed 让这份缓存
        // 不被复用（下次请求重新尝试该会话）。
        console.warn(`[dsh-search-jump] 会话 ${sessionId} 内搜索失败：${errorMessage(error)}`)
        return { item, sessionId, revision, fetched: 0, hits: [], failed: true }
      }
    }))

    for (const result of results) {
      scanned += 1
      sessionIds.push(result.sessionId)
      revisions.set(result.sessionId, result.revision)
      scannedEvents += result.fetched
      if (result.failed === true) failed += 1
      for (const hit of result.hits) {
        collected.push({ ...hit, sessionId: result.sessionId, title: '', turn: 0 })
      }
    }

    index += batch.length
    if (collected.length >= options.maxHits) {
      capped = index < sessions.length
      break
    }
  }

  collected.sort(compareFlatHits)
  const trimmed = collected.length > options.maxHits
    ? collected.slice(0, options.maxHits)
    : collected
  const truncated = capped ||
    trimmed.length < collected.length ||
    sessions.length < sorted.length

  return {
    at: Date.now(),
    sessionIds,
    revisions,
    fingerprint: flatFingerprint(sessionIds, revisions),
    hits: trimmed,
    truncated,
    scanned,
    scannedEvents,
    failed,
    totalSessions: sorted.length,
    costMs: Date.now() - startedAt,
  }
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
 * view=flat：整份结果缓存 + 偏移分页。
 *
 * - 首次（或缓存失效）请求：扫一遍时间序会话列表，合并 + 全局排序 + 缓存；
 * - 后续请求：`listSessions` 只为校验会话修订，命中数据纯内存切片（不再 searchEvents）；
 * - 带 cursor 但缓存 miss：从头重建，再按 offset 切片；若 offset 超过新数组长度，
 *   返回空 + hasMore:false + cursorReset:true。
 */
async function searchFlat (ctx, options) {
  const signature = cursorSignature(options)
  const cacheKey = flatCacheKey(options)
  let reset = options.cursorReset === true
  let offset = 0
  if (options.cursor !== null && options.cursor !== undefined) {
    if (reset !== true && options.cursor.view === VIEW_FLAT && options.cursor.sig === signature) {
      offset = options.cursor.offset
    } else {
      // 签名/视图不符或 cursor 非法：回到首屏。
      reset = true
    }
  }

  const records = await ctx.sessionQuery.listSessions()
  const resolveUpdatedAt = makeUpdatedAtResolver(ctx)
  const resolveRevision = makeRevisionResolver(ctx)
  const sorted = sortSessionsByUpdatedAt(Array.isArray(records) ? records : [], resolveUpdatedAt)
  const byId = new Map(sorted.map((item) => [item.record.header.id, item]))
  const revisionOf = (sessionId) => {
    const item = byId.get(sessionId)
    if (item === undefined) return null
    return resolveRevision(item.record.header, item.updatedAt)
  }

  let entry = flatCacheGet(cacheKey)
  let rebuilt = false
  if (entry !== undefined) {
    let valid = Date.now() - entry.at < FLAT_CACHE_TTL_MS && entry.failed === 0
    if (valid) {
      // 任一参与扫描的会话修订变化 / 消失 → 整份失效重扫。
      for (const sessionId of entry.sessionIds) {
        if (revisionOf(sessionId) !== entry.revisions.get(sessionId)) {
          valid = false
          break
        }
      }
    }
    if (valid !== true) entry = undefined
  }

  if (entry === undefined) {
    entry = await buildFlatResult(ctx, options, sorted, resolveRevision)
    rebuilt = true
    // 有会话失败时不缓存这份残缺结果，让下一次请求重试。
    if (entry.failed === 0) flatCachePut(cacheKey, entry)
  }

  const totalHits = entry.hits.length
  const base = {
    view: VIEW_FLAT,
    truncated: entry.truncated === true,
    scannedSessions: entry.scanned,
    totalHits,
    totalSessions: entry.totalSessions,
    scanned: rebuilt ? entry.scanned : 0,
    scannedEvents: rebuilt ? entry.scannedEvents : 0,
    cursorReset: false,
  }

  if (offset > totalHits) {
    // 重建后比原偏移还短：这份客户端列表已经无法续接，让它重置。
    return { ...base, hits: [], total: 0, nextCursor: null, hasMore: false, cursorReset: true }
  }

  const slice = entry.hits.slice(offset, offset + options.pageSize)
  const nextOffset = offset + slice.length
  let nextCursor = null
  if (nextOffset < totalHits) {
    nextCursor = encodeCursor({ sig: signature, view: VIEW_FLAT, offset: nextOffset })
  }
  const hits = await enrichFlatSlice(ctx, slice, options.scope, entry.revisions)
  return {
    ...base,
    hits,
    total: hits.length,
    nextCursor,
    hasMore: nextOffset < totalHits && nextCursor !== null,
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
async function searchTitles (ctx, query, limit) {
  const records = await ctx.sessionQuery.listSessions()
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
      ? await searchTitles(ctx, options.query, options.limit)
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
        total: 0,
        ...(effectiveView === VIEW_FLAT
          ? { truncated: false, hits: [], scannedSessions: 0, totalHits: 0 }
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
