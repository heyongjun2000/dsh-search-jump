/**
 * dsh-search-jump —— Host 半边（v0.2）。
 *
 * 职责：
 * 1. 在 webServer 上挂同源 JSON 路由 /search-jump/api/*；
 * 2. 用 ctx.sessionQuery 做跨会话搜索：dialog / title / all 三种范围，
 *    每个会话取最多 perSession 条命中，按会话候选顺序分组返回。
 *
 * 约定：本文件不 import 任何 DSH 内部包，只通过 ctx 服务取数据，避免版本耦合。
 */

export const name = 'dsh-search-jump'

/** webServer 提供路由，sessionQuery 提供搜索与事件读取。 */
export const inject = ['webServer', 'sessionQuery']

const PLUGIN_VERSION = '0.2.0'
const API_PREFIX = '/search-jump/api'
const DEFAULT_LIMIT = 30
const MAX_LIMIT = 50
const MAX_QUERY_CHARS = 200
const DEFAULT_PER_SESSION = 3
const MIN_PER_SESSION = 1
const MAX_PER_SESSION = 10
const TURN_CACHE_TTL_MS = 5 * 60 * 1000
const CACHE_MAX = 500
/** 逐个会话调用 searchEvents 时的批大小。 */
const SESSION_SEARCH_BATCH = 4
/** 补标题/轮次时的并发上限。 */
const ENRICH_CONCURRENCY = 4
/** 标题搜索时 readTitleSnapshots 的分块大小。 */
const TITLE_CHUNK_SIZE = 50

const SCOPE_DIALOG = 'dialog'
const SCOPE_TITLE = 'title'
const SCOPE_ALL = 'all'
const VALID_SCOPES = new Set([SCOPE_DIALOG, SCOPE_TITLE, SCOPE_ALL])

/** 对话事件类型。 */
const DIALOG_EVENT_TYPES = ['user/message', 'assistant/message']
/** 工具相关事件类型（`tool/*`，按 known-event-types 列全）。 */
const TOOL_EVENT_TYPES = ['tool/call', 'tool/result', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start']
/** all 范围 = 对话 + 工具。 */
const ALL_EVENT_TYPES = [...DIALOG_EVENT_TYPES, ...TOOL_EVENT_TYPES]

/** sessionId -> { at, starts }，starts 是 turn/start 的 seq 升序数组。 */
const turnCache = new Map()
/** sessionId -> { at, title, eventSeq, updatedAt }，避免每次搜索重读标题。 */
const titleCache = new Map()

/** 有界缓存写入：超过上限时丢最老的一条。 */
function cacheSet (cache, key, value) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

/** 写一个 JSON 响应；任何序列化失败都退化成最小错误体。 */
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

/** 把任意异常压成可展示的字符串。 */
function errorMessage (error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return String(error)
  } catch {
    return '未知错误'
  }
}

/** 解析 limit：非法值回退默认值，并夹在 1..MAX_LIMIT。 */
function parseLimit (raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_LIMIT
  const value = Number(raw)
  if (!Number.isFinite(value)) return DEFAULT_LIMIT
  const integer = Math.trunc(value)
  if (integer < 1) return 1
  return Math.min(integer, MAX_LIMIT)
}

/** 解析 perSession：默认 3，夹在 1..10。 */
function parsePerSession (raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_PER_SESSION
  const value = Number(raw)
  if (!Number.isFinite(value)) return DEFAULT_PER_SESSION
  const integer = Math.trunc(value)
  if (integer < MIN_PER_SESSION) return MIN_PER_SESSION
  return Math.min(integer, MAX_PER_SESSION)
}

/** 解析 scope：非法值回退 dialog。 */
function parseScope (raw) {
  if (raw === null || raw === undefined) return SCOPE_DIALOG
  return VALID_SCOPES.has(raw) ? raw : SCOPE_DIALOG
}

/** 去掉 snippet 里的多余空白，避免结果行被换行撑高。 */
function normalizeSnippet (value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim()
}

/** 标题/查询的包含匹配归一化：小写 + 空白折叠 + 去首尾。 */
function normalizeText (value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** bestMatch / event 的类型 -> 展示用角色。 */
function roleOf (type) {
  if (type === 'user/message') return 'user'
  if (type === 'assistant/message') return 'assistant'
  if (type === 'session/title') return 'title'
  return typeof type === 'string' && type !== '' ? type : 'unknown'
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

/** 二分统计 seq 之前（含自身）的 turn/start 个数，即轮次号。 */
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

/** 固定并发地映射数组，保持结果顺序。 */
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

/** 批量读取标题详情；单会话失败隔离，带 5 分钟缓存。 */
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

/** 分块读取标题，避免一次 readTitleSnapshots 传入过多 id。 */
async function collectTitlesChunked (sessionQuery, sessionIds) {
  const titles = new Map()
  const unique = [...new Set(sessionIds)]
  for (let start = 0; start < unique.length; start += TITLE_CHUNK_SIZE) {
    const part = await collectTitles(sessionQuery, unique.slice(start, start + TITLE_CHUNK_SIZE))
    for (const [sessionId, detail] of part) titles.set(sessionId, detail)
  }
  return titles
}

/** 把单个会话的 searchEvents 局部命中整理成组内条目（turn 稍后补）。 */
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

/** 给组内命中补轮次并按 turn/seq 升序排序。 */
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
 * dialog / all：先用 searchSessions 找候选会话，再逐会话 searchEvents 取多条命中。
 * 整体顺序 = searchSessions 的候选顺序（最佳命中相关度），组内按 turn 升序。
 */
async function searchDialogs (ctx, query, limit, perSession, scope) {
  const eventTypes = scope === SCOPE_ALL ? ALL_EVENT_TYPES : DIALOG_EVENT_TYPES
  const eventFilters = [
    { kind: 'type', values: eventTypes },
    { kind: 'surface', values: ['current'] },
  ]
  // 候选会话多要一些：至少够 limit 条，并留 8 个稀疏会话余量。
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
        return {
          candidate,
          eventPage,
          rank: start + offset,
          sessionId,
        }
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

  // 按条目数截断；组内先保留最相关的前 remaining 条，稍后再按 turn 排序。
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
    const detail = titles.get(group.sessionId)
    group.title = detail?.title ?? ''
    await enrichGroup(ctx.sessionQuery, group)
    // 每条命中都带标题，客户端分组/扁平都能直接用。
    group.hits = group.hits.map((hit) => ({ ...hit, title: group.title }))
    return group
  })

  const hits = groups.flatMap((group) => group.hits)
  return { groups, hits }
}

/**
 * title：不查 FTS 正文，用 listSessions 的顺序 + 折叠标题做包含匹配。
 * 标题命中没有对话轮次：turn=0、role='title'，点击只打开会话不跳转。
 */
async function searchTitles (ctx, query, limit) {
  const records = await ctx.sessionQuery.listSessions()
  const rows = Array.isArray(records) ? records : []
  const needle = normalizeText(query)

  const groups = []
  // 按 listSessions 的最近更新时间倒序分块读标题，凑够 limit 就停。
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

/** 执行一次搜索；scope 决定走 FTS 还是标题包含。 */
async function search (ctx, query, limit, perSession, scope) {
  if (scope === SCOPE_TITLE) return searchTitles(ctx, query, limit)
  return searchDialogs(ctx, query, limit, perSession, scope)
}

/** 从请求 URL 上取查询参数，兼容 q 与 query 两种写法。 */
function readQuery (url) {
  const raw = url.searchParams.get('q') ?? url.searchParams.get('query') ?? ''
  return raw.trim().slice(0, MAX_QUERY_CHARS)
}

/**
 * 跨站请求防护：拒绝 Sec-Fetch-Site: cross-site，以及 Origin/Host 不一致的浏览器请求。
 * 无 Origin/Host 的桌面 IPC 桥、file:// 与 Origin: null 放行（它们不是可伪造的跨站浏览器请求）。
 */
function rejectCrossSite (req) {
  try {
    const headers = req !== null && typeof req === 'object' && req.headers !== null && typeof req.headers === 'object'
      ? req.headers
      : {}
    const fetchSite = headers['sec-fetch-site']
    if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') return true

    const origin = headers.origin
    if (typeof origin !== 'string' || origin === '' || origin === 'null') return false
    // Electron 的 file:// 渲染进程可能带这个 Origin；不是可伪造的跨站来源。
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

/** 路由总入口；所有失败都转成 JSON，绝不让异常穿出 handler。 */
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
        defaultPerSession: DEFAULT_PER_SESSION,
      })
      return
    }

    if (url.pathname !== `${API_PREFIX}/search`) {
      writeJson(res, 404, { ok: false, error: { message: `未知接口：${url.pathname}` } })
      return
    }

    const query = readQuery(url)
    const limit = parseLimit(url.searchParams.get('limit'))
    const perSession = parsePerSession(url.searchParams.get('perSession'))
    const scope = parseScope(url.searchParams.get('scope'))
    if (query === '') {
      writeJson(res, 200, {
        ok: true,
        query: '',
        scope,
        limit,
        perSession,
        total: 0,
        groups: [],
        hits: [],
      })
      return
    }

    try {
      const result = await search(ctx, query, limit, perSession, scope)
      writeJson(res, 200, {
        ok: true,
        query,
        scope,
        limit,
        perSession,
        total: result.hits.length,
        groups: result.groups,
        hits: result.hits,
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
    // 最后一道保险：连响应头都没写出去也必须收口。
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
