/**
 * dsh-search-jump —— Host 半边（v0.3）。
 *
 * 职责：
 * 1. 同源 JSON 路由 /search-jump/api/*；
 * 2. 两种检索：
 *    - sort=time（默认）：listSessions 按 updatedAt 倒序，逐会话 searchEvents 扫描，
 *      游标分页 + hasMore，支持滑到底自动加载；
 *    - sort=relevance：保留 v0.2 行为，searchSessions 候选顺序 + 每会话多条命中。
 * 3. scope = dialog / title / all；perSession / pageSize / scanLimit 夹取。
 *
 * 约定：不 import 任何 DSH 内部包，只通过 ctx 服务取数据。
 */

export const name = 'dsh-search-jump'

/** webServer 提供路由，sessionQuery 提供搜索与事件读取。 */
export const inject = ['webServer', 'sessionQuery']

const PLUGIN_VERSION = '0.3.0'
const API_PREFIX = '/search-jump/api'

// 相关度模式（v0.2 兼容）的 limit。
const DEFAULT_LIMIT = 30
const MAX_LIMIT = 50
// 时间序分页。
const DEFAULT_PAGE_SIZE = 8
const MIN_PAGE_SIZE = 1
const MAX_PAGE_SIZE = 20
const DEFAULT_SCAN_LIMIT = 40
const MAX_SCAN_LIMIT = 200
const CURSOR_VERSION = 1
const CURSOR_MAX_CHARS = 8192
// 每会话命中。
const DEFAULT_PER_SESSION = 5
const MIN_PER_SESSION = 1
const MAX_PER_SESSION = 10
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

const SCOPE_DIALOG = 'dialog'
const SCOPE_TITLE = 'title'
const SCOPE_ALL = 'all'
const VALID_SCOPES = new Set([SCOPE_DIALOG, SCOPE_TITLE, SCOPE_ALL])

const DIALOG_EVENT_TYPES = ['user/message', 'assistant/message']
const TOOL_EVENT_TYPES = ['tool/call', 'tool/result', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start']
const ALL_EVENT_TYPES = [...DIALOG_EVENT_TYPES, ...TOOL_EVENT_TYPES]

/** sessionId -> { at, starts }。 */
const turnCache = new Map()
/** sessionId -> { at, title, eventSeq, updatedAt }。 */
const titleCache = new Map()

/** 有界缓存写入。 */
function cacheSet (cache, key, value) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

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

/** 时间序每页会话分组数。 */
function parsePageSize (raw) {
  return clampInteger(raw, DEFAULT_PAGE_SIZE, MIN_PAGE_SIZE, MAX_PAGE_SIZE)
}

/** 时间序单次请求最多扫描的会话数。 */
function parseScanLimit (raw) {
  return clampInteger(raw, DEFAULT_SCAN_LIMIT, 1, MAX_SCAN_LIMIT)
}

/** perSession 默认 5，夹在 1..10。 */
function parsePerSession (raw) {
  return clampInteger(raw, DEFAULT_PER_SESSION, MIN_PER_SESSION, MAX_PER_SESSION)
}

function parseScope (raw) {
  if (raw === null || raw === undefined) return SCOPE_DIALOG
  return VALID_SCOPES.has(raw) ? raw : SCOPE_DIALOG
}

function parseSort (raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_SORT
  return VALID_SORTS.has(raw) ? raw : DEFAULT_SORT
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

/** 读取一个会话的全部 turn/start seq；带 5 分钟缓存。 */
async function loadTurnStarts (sessionQuery, sessionId) {
  const now = Date.now()
  const cached = turnCache.get(sessionId)
  if (cached !== undefined && now - cached.at < TURN_CACHE_TTL_MS) return cached.starts

  const events = await sessionQuery.listEvents(sessionId)
  const starts = []
  for (const event of events) {
    if (event !== null && typeof event === 'object' && event.type === 'turn/start') {
      starts.push(event.seq)
    }
  }
  cacheSet(turnCache, sessionId, { at: now, starts })
  return starts
}

function turnAt (starts, seq) {
  if (!Number.isFinite(seq) || starts.length === 0) return 0
  let low = 0
  let high = starts.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (starts[middle] <= seq) low = middle + 1
    else high = middle
  }
  return low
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

/** cursor 签名：查询/范围/分页参数一变就从头开始。 */
function cursorSignature (options) {
  return JSON.stringify([
    options.sort,
    options.query,
    options.scope,
    options.perSession,
    options.pageSize,
  ])
}

function encodeCursor (payload) {
  try {
    return Buffer.from(JSON.stringify({ v: CURSOR_VERSION, ...payload }), 'utf8').toString('base64url')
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
    if (typeof parsed.sig !== 'string' || typeof parsed.lastId !== 'string') return null
    if (!Number.isFinite(parsed.lastUpdatedAt) || !Number.isFinite(parsed.index)) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * 计算下一页起点：优先按 lastId 在最新列表中定位；会话被删时按
 * lastUpdatedAt 找第一条更旧的记录；再不行才退回 index。
 */
function positionAfter (sorted, cursor) {
  const byId = sorted.findIndex((item) => item.record.header.id === cursor.lastId)
  if (byId >= 0) return byId + 1
  const lastUpdatedAt = cursor.lastUpdatedAt
  const lastId = cursor.lastId
  const byTime = sorted.findIndex((item) => (
    item.updatedAt < lastUpdatedAt ||
    (item.updatedAt === lastUpdatedAt && item.record.header.id.localeCompare(lastId) > 0)
  ))
  if (byTime >= 0) return byTime
  if (Number.isFinite(cursor.index)) {
    return Math.min(Math.max(Math.trunc(cursor.index), 0), sorted.length)
  }
  return 0
}

/** 单个会话按时间序生成组；标题范围不需要 searchEvents。 */
async function timeGroupFor (ctx, item, options) {
  const header = item.record.header
  const sessionId = header.id
  const base = {
    sessionId,
    title: '',
    cwd: typeof header.cwd === 'string' ? header.cwd : '',
    bestRank: 0,
    bestTime: item.updatedAt,
    updatedAt: item.updatedAt,
  }

  if (options.scope === SCOPE_TITLE) {
    const detail = options.titles?.get(sessionId)
    if (detail === undefined || detail.title === '') return null
    if (!normalizeText(detail.title).includes(options.needle)) return null
    const time = detail.updatedAt > 0 ? detail.updatedAt : item.updatedAt
    return {
      ...base,
      title: detail.title,
      hits: [{
        sessionId,
        title: detail.title,
        eventSeq: detail.eventSeq,
        turn: 0,
        role: 'title',
        snippet: detail.title,
        time,
      }],
    }
  }

  try {
    const eventPage = await ctx.sessionQuery.searchEvents({
      sessionId,
      query: options.query,
      filters: options.eventFilters,
      limit: options.perSession,
    })
    const items = Array.isArray(eventPage?.items) ? eventPage.items : []
    const hits = []
    for (const hit of items) {
      if (hit === null || typeof hit !== 'object') continue
      hits.push({
        sessionId,
        eventSeq: Number.isFinite(hit.seq) ? hit.seq : 0,
        turn: 0,
        role: roleOf(hit.type),
        snippet: normalizeSnippet(hit.snippet),
        time: Number.isFinite(hit.time) ? hit.time : 0,
      })
      if (hits.length >= options.perSession) break
    }
    if (hits.length === 0) return null
    const eventHeader = eventPage?.session
    return {
      ...base,
      cwd: typeof eventHeader?.cwd === 'string' ? eventHeader.cwd : base.cwd,
      hits,
    }
  } catch (error) {
    console.warn(`[dsh-search-jump] 会话 ${sessionId} 内搜索失败：${errorMessage(error)}`)
    return null
  }
}

/**
 * sort=time：按 updatedAt 倒序扫描会话，返回最多 pageSize 个会话组。
 * scanLimit 限制单次扫描数；没有命中且还有更多时返回空 groups + nextCursor。
 */
async function searchTime (ctx, options) {
  const records = await ctx.sessionQuery.listSessions()
  const sorted = sortSessionsByUpdatedAt(Array.isArray(records) ? records : [], makeUpdatedAtResolver(ctx))
  const signature = cursorSignature(options)

  let reset = options.cursorReset === true
  let start = 0
  if (options.cursor !== null && options.cursor !== undefined && reset !== true) {
    if (options.cursor.sig !== signature) {
      reset = true
    } else {
      start = positionAfter(sorted, options.cursor)
    }
  }
  if (start > sorted.length) start = sorted.length

  const sliceEnd = Math.min(sorted.length, start + options.scanLimit)
  const slice = sorted.slice(start, sliceEnd)
  const titles = options.scope === SCOPE_TITLE
    ? await collectTitlesChunked(ctx.sessionQuery, slice.map((item) => item.record.header.id))
    : null

  const eventFilters = eventFiltersForScope(options.scope)
  const groupOptions = {
    query: options.query,
    scope: options.scope,
    perSession: options.perSession,
    eventFilters,
    titles,
    needle: normalizeText(options.query),
  }

  const groups = []
  let index = start
  let scanned = 0
  while (index < sliceEnd && scanned < options.scanLimit && groups.length < options.pageSize) {
    const batch = sorted.slice(
      index,
      Math.min(index + SESSION_SEARCH_BATCH, sliceEnd, index + (options.scanLimit - scanned)),
    )
    const results = await Promise.all(batch.map((item) => timeGroupFor(ctx, item, groupOptions)))
    let stop = false
    let processed = 0
    for (let offset = 0; offset < results.length; offset += 1) {
      processed = offset + 1
      const group = results[offset]
      if (group === null) continue
      group.bestRank = groups.length
      groups.push(group)
      if (groups.length >= options.pageSize) {
        index += offset + 1
        stop = true
        break
      }
    }
    if (stop) {
      scanned += processed
      break
    }
    scanned += batch.length
    index += batch.length
  }

  // 时间序组内按事件时间/seq 升序；标题组 turn=0，不参与。
  if (options.scope !== SCOPE_TITLE && groups.length > 0) {
    const titleMap = await collectTitlesChunked(ctx.sessionQuery, groups.map((group) => group.sessionId))
    await mapLimit(groups, ENRICH_CONCURRENCY, async (group) => {
      group.title = titleMap.get(group.sessionId)?.title ?? ''
      let starts = []
      try {
        starts = await loadTurnStarts(ctx.sessionQuery, group.sessionId)
      } catch (error) {
        console.warn(`[dsh-search-jump] 计算会话 ${group.sessionId} 的轮次失败：${errorMessage(error)}`)
      }
      group.hits = group.hits.map((hit) => ({
        ...hit,
        turn: Math.max(1, turnAt(starts, hit.eventSeq)),
        title: group.title,
      })).sort((left, right) => (
        (left.time || 0) - (right.time || 0) || left.eventSeq - right.eventSeq
      ))
      return group
    })
  }

  const endIndex = Math.min(index, sorted.length)
  const hasMore = endIndex < sorted.length
  const last = endIndex > 0 ? sorted[endIndex - 1] : null
  const nextCursor = hasMore && last !== null
    ? encodeCursor({
        sig: signature,
        lastId: last.record.header.id,
        lastUpdatedAt: last.updatedAt,
        index: endIndex,
      })
    : null

  const hits = groups.flatMap((group) => group.hits)
  return {
    groups,
    hits,
    nextCursor,
    hasMore: hasMore && nextCursor !== null,
    scanned,
    cursorReset: reset === true,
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
        const eventPage = await ctx.sessionQuery.searchEvents({
          sessionId,
          query,
          filters: eventFilters,
          limit: perSession,
        })
        return { candidate, eventPage, rank: start + offset, sessionId }
      } catch (error) {
        console.warn(`[dsh-search-jump] 会话 ${sessionId} 内搜索失败：${errorMessage(error)}`)
        return null
      }
    }))

    for (const result of results) {
      if (result === null) continue
      const items = Array.isArray(result.eventPage?.items) ? result.eventPage.items : []
      const hits = toGroupHits(result.sessionId, items, perSession)
      if (hits.length === 0) continue
      const header = result.eventPage?.session ?? result.candidate?.header ?? {}
      rawGroups.push({
        sessionId: result.sessionId,
        title: '',
        cwd: typeof header?.cwd === 'string' ? header.cwd : '',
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
    return {
      ...result,
      sort: SORT_RELEVANCE,
      nextCursor: null,
      hasMore: false,
      scanned: 0,
      cursorReset: false,
    }
  }
  return { ...(await searchTime(ctx, options)), sort: SORT_TIME }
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
      writeJson(res, 200, {
        ok: true,
        service: 'dsh-search-jump',
        version: PLUGIN_VERSION,
        sessionQuery: typeof ctx.sessionQuery?.searchSessions === 'function',
        scopes: [...VALID_SCOPES],
        sorts: [...VALID_SORTS],
        defaultSort: DEFAULT_SORT,
        defaultPageSize: DEFAULT_PAGE_SIZE,
        defaultScanLimit: DEFAULT_SCAN_LIMIT,
        defaultPerSession: DEFAULT_PER_SESSION,
      })
      return
    }

    if (url.pathname !== `${API_PREFIX}/search`) {
      writeJson(res, 404, { ok: false, error: { message: `未知接口：${url.pathname}` } })
      return
    }

    const query = readQuery(url)
    const scope = parseScope(url.searchParams.get('scope'))
    const sort = parseSort(url.searchParams.get('sort'))
    const perSession = parsePerSession(url.searchParams.get('perSession'))
    const pageSize = parsePageSize(url.searchParams.get('pageSize'))
    const scanLimit = parseScanLimit(url.searchParams.get('scanLimit'))
    const limit = parseLimit(url.searchParams.get('limit'))
    const rawCursor = url.searchParams.get('cursor') ?? ''
    const decodedCursor = decodeCursor(rawCursor)
    const cursorReset = rawCursor !== '' && decodedCursor === null
    const cursor = cursorReset ? null : decodedCursor

    if (query === '') {
      writeJson(res, 200, {
        ok: true,
        query: '',
        scope,
        sort,
        limit,
        pageSize,
        scanLimit,
        perSession,
        total: 0,
        groups: [],
        hits: [],
        nextCursor: null,
        hasMore: false,
        scanned: 0,
        cursorReset,
      })
      return
    }

    try {
      const result = await search(ctx, {
        query,
        scope,
        sort,
        limit,
        pageSize,
        scanLimit,
        perSession,
        cursor,
        cursorReset,
      })
      writeJson(res, 200, {
        ok: true,
        query,
        scope,
        sort,
        limit,
        pageSize,
        scanLimit,
        perSession,
        total: result.hits.length,
        groups: result.groups,
        hits: result.hits,
        nextCursor: result.nextCursor ?? null,
        hasMore: result.hasMore === true,
        scanned: Number.isFinite(result.scanned) ? result.scanned : 0,
        cursorReset: result.cursorReset === true,
      })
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
