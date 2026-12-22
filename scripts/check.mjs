#!/usr/bin/env node
/**
 * dsh-search-jump 自检（纯本地、无网络、无真实 DSH）：
 * 1. package.json 必填字段与文件存在性；
 * 2. host / client 两个入口的语法校验；
 * 3. Host：
 *    - sort=relevance 回归（v0.2 候选顺序、groups/hits）；
 *    - sort=time 时间序、cursor 往返、会话删除、签名变更、空页推进、scanLimit；
 *    - scope 三档、perSession 夹取、失败隔离、跨站防护；
 * 4. Client：slot 注册、分组合并、自动续拉上限、AbortController、SearchPage 渲染、跳转/重试。
 *
 * 不连接真实 DSH，不读写 profile，可安全重复执行。
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
let passed = 0

function check (condition, message, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok  ${message}`)
    return
  }
  failures.push(message)
  console.error(`  FAIL ${message}${detail === undefined ? '' : `\n       ${detail}`}`)
}

function section (title) {
  console.log(`\n${title}`)
}

function delay (ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function clone (value) {
  return JSON.parse(JSON.stringify(value))
}

function syntaxCheckHost () {
  check(true, 'lib/index.js ESM 解析通过（动态 import 等价于 --check）')
}

function syntaxCheckClient () {
  try {
    new vm.Script(readFileSync(join(root, 'client.js'), 'utf8'), { filename: 'client.js' })
    check(true, 'client.js 语法解析通过（vm.Script 等价于 --check）')
  } catch (error) {
    check(false, 'client.js 语法解析通过（vm.Script 等价于 --check）', String(error))
  }
}

function makeResponse () {
  const state = { status: 0, headers: null, body: '', destroyed: false }
  return {
    state,
    writeHead (status, headers) {
      state.status = status
      state.headers = headers
    },
    end (body) {
      state.body = body ?? ''
    },
    destroy () {
      state.destroyed = true
    },
  }
}

function makeEvent (seq, type, snippet, time) {
  return {
    seq,
    type,
    time: time ?? seq * 1000,
    surface: 'current',
    snippet,
  }
}

function makeCandidate (id, cwd) {
  return {
    header: { id, cwd },
    live: false,
    persisted: true,
    bestMatch: { sessionId: id, seq: 0, type: 'user/message', time: 0, surface: 'current', snippet: '' },
  }
}

function makeRecord (id, cwd, createdAt) {
  return { header: { id, cwd, createdAt }, live: false, persisted: true }
}

async function runHostChecks () {
  section('Host 半边')
  const host = await import(pathToFileURL(join(root, 'lib/index.js')).href)

  check(host.name === 'dsh-search-jump', '导出 name = dsh-search-jump')
  check(Array.isArray(host.inject), '导出 inject 数组')
  check(host.inject.includes('webServer'), 'inject 含 webServer')
  check(host.inject.includes('sessionQuery'), 'inject 含 sessionQuery')
  check(typeof host.apply === 'function', '导出 apply 函数')

  const state = {
    candidates: [],
    records: [],
    events: {},
    rawEvents: {},
    eventQueries: new Map(),
    starts: {},
    titles: {},
    updatedAt: {},
    liveSessions: new Set(),
    archived: new Set(),
    calls: { sessions: [], events: [], titles: [], lists: 0, reads: 0 },
    // DSH 0.3.0-rc.4 的投影读取接口；hot=live Session，cache=冷会话零 I/O。
    projectionReads: { hot: [], cache: [], legacyHot: 0, legacyCache: 0 },
    legacyProjectionApi: false,
    failSearchSessions: false,
    failEventSessions: new Set(),
    ignoreEventLimit: false,
    // 模拟 dsh-session-query-sqlite 的 maxLimit：limit 超限抛 SESSION_QUERY_INVALID_LIMIT。
    maxEventLimit: 100,
  }

  const routes = []
  const effects = []

  function projectionBlock (id) {
    return {
      values: {
        sessionListMetadata: { lastPromptAt: state.updatedAt[id] ?? 0 },
      },
    }
  }

  const fakeCtx = {
    effect (fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    webServer: {
      register (route) {
        routes.push(route)
        return () => {}
      },
    },
    get (name) {
      if (name === 'workspaceRegistry') {
        return { archivedSessionIds: [...state.archived] }
      }
      if (name === 'sessions') {
        return {
          get (id) {
            return state.liveSessions.has(id) ? { id } : undefined
          },
        }
      }
      if (name === 'sessionProjections') {
        if (state.legacyProjectionApi) {
          return {
            snapshot (session) {
              state.projectionReads.legacyHot += 1
              return projectionBlock(session.id)
            },
          }
        }
        return {
          getProjections (session, keys) {
            state.projectionReads.hot.push({ id: session.id, keys: [...(keys ?? [])] })
            return projectionBlock(session.id)
          },
          getProjectionsFromCache (header, keys) {
            state.projectionReads.cache.push({ id: header.id, keys: [...(keys ?? [])] })
            return projectionBlock(header.id)
          },
        }
      }
      if (name === 'sessionProjectionCache') {
        return {
          // rc.4 的真实形状：只有调用方不应再依赖的 checkpoint 写入面，没有 cachedSnapshot。
          checkpointRowsFor () { return undefined },
          checkpointRowsForHeader () { return undefined },
          ...(state.legacyProjectionApi
            ? {
                cachedSnapshot (header) {
                  state.projectionReads.legacyCache += 1
                  return projectionBlock(header.id)
                },
              }
            : {}
          ),
        }
      }
      return undefined
    },
    sessionQuery: {
      async searchSessions (request) {
        state.calls.sessions.push(clone(request))
        if (state.failSearchSessions) throw new Error('模拟后端故障')
        const pool = state.candidates.length > 0
          ? state.candidates
          : state.records.map((record) => ({ header: record.header }))
        return { items: pool.slice(0, request.limit ?? 20), nextCursor: undefined }
      },
      async searchEvents (request) {
        state.calls.events.push(clone(request))
        if (state.failEventSessions.has(request.sessionId)) {
          throw new Error('模拟会话内搜索故障')
        }
        const limit = request.limit ?? 20
        if (limit > state.maxEventLimit) {
          const failure = new Error(
            `session-search limit must be an integer between 1 and ${state.maxEventLimit}`,
          )
          failure.code = 'SESSION_QUERY_INVALID_LIMIT'
          throw failure
        }
        const all = state.events[request.sessionId] ?? []
        let offset = 0
        if (typeof request.cursor === 'string' && request.cursor !== '') {
          offset = JSON.parse(Buffer.from(request.cursor, 'base64url').toString('utf8')).offset
        }
        const items = state.ignoreEventLimit ? all : all.slice(offset, offset + limit)
        for (const item of items) state.eventQueries.set(item, request.query)
        const nextOffset = offset + items.length
        const candidate = state.candidates.find((item) => item.header.id === request.sessionId)
        const record = state.records.find((item) => item.header.id === request.sessionId)
        return {
          session: {
            id: request.sessionId,
            cwd: candidate?.header?.cwd ?? record?.header?.cwd ?? '',
          },
          items,
          // 与 SessionSearchPage 契约一致：只有还有下一页时才带 nextCursor。
          ...(state.ignoreEventLimit === false && items.length > 0 && nextOffset < all.length
            ? {
                nextCursor: Buffer
                  .from(JSON.stringify({ v: 1, offset: nextOffset }), 'utf8')
                  .toString('base64url'),
              }
            : {}),
        }
      },
      async readTitleSnapshots (ids) {
        state.calls.titles.push([...ids])
        return ids.map((id) => {
          const title = state.titles[id]
          return {
            sessionId: id,
            status: 'fulfilled',
            value: {
              session: { id },
              ...(title === undefined ? {} : {
                title: {
                  title: title.title,
                  eventSeq: title.eventSeq,
                  updatedAt: title.updatedAt,
                },
              }),
            },
          }
        })
      },
      async readSession (sessionId) {
        state.calls.reads += 1
        const starts = (state.starts[sessionId] ?? []).map((entry) => typeof entry === 'number'
          ? { seq: entry, type: 'turn/start' }
          : { seq: entry.seq, type: 'turn/start', data: { turn: entry.turn } })
        const messages = state.rawEvents[sessionId] ?? (state.events[sessionId] ?? []).map(item => {
          // 既有 fixtures 只提供命中列表、不区分查询词；正文里带上测试用到的词，
          // 让「正文复核」不改变这些用例的语义（复核本身由专门的 rawEvents 用例覆盖）。
          const text = `alpha hit beta other boom x zzz ${item.snippet}`
          const content = [{ type: 'text', text }]
          const data = item.type === 'user/message' ? { content } : { message: { content } }
          return { ...item, data }
        })
        return { events: [...starts, ...messages].sort((left, right) => left.seq - right.seq) }
      },
      async listSessions () {
        state.calls.lists += 1
        return state.records
      },
    },
  }

  function resetCalls () {
    state.calls = { sessions: [], events: [], titles: [], lists: 0, reads: 0 }
    state.projectionReads = { hot: [], cache: [], legacyHot: 0, legacyCache: 0 }
  }

  function setDialogScenario () {
    state.candidates = [
      makeCandidate('s-b', 'C:/b'),
      makeCandidate('s-a', 'C:/a'),
      makeCandidate('s-c', 'C:/c'),
    ]
    state.events = {
      's-b': [
        makeEvent(25, 'assistant/message', 'Beta\nsecond'),
        makeEvent(5, 'user/message', 'Beta first'),
      ],
      's-a': [
        makeEvent(25, 'assistant/message', 'Alpha third'),
        makeEvent(5, 'user/message', 'Alpha first'),
        makeEvent(15, 'user/message', 'Alpha second'),
      ],
      's-c': [makeEvent(2, 'user/message', 'Gamma only')],
    }
    state.starts = { 's-a': [0, 10, 20], 's-b': [0, 10, 20], 's-c': [0] }
    state.titles = {
      's-a': { title: 'Alpha session', eventSeq: 6, updatedAt: 1760000000100 },
      's-b': { title: 'Beta session', eventSeq: 26, updatedAt: 1760000000200 },
      's-c': { title: 'Gamma session', eventSeq: 3, updatedAt: 1760000000300 },
    }
    state.records = [
      makeRecord('s-b', 'C:/b', 200),
      makeRecord('s-a', 'C:/a', 100),
      makeRecord('s-c', 'C:/c', 300),
    ]
    state.updatedAt = {}
    state.liveSessions.clear()
    state.failSearchSessions = false
    state.failEventSessions.clear()
    state.ignoreEventLimit = false
    resetCalls()
  }

  function setTimeScenario () {
    state.candidates = []
    state.records = [
      makeRecord('t-a', 'C:/a', 10),
      makeRecord('t-b', 'C:/b', 20),
      makeRecord('t-c', 'C:/c', 30),
      makeRecord('t-d', 'C:/d', 40),
      makeRecord('t-e', 'C:/e', 50),
    ]
    // 顺序故意与 createdAt 相反：t-b 最新、t-e 最旧。
    state.updatedAt = { 't-a': 500, 't-b': 900, 't-c': 800, 't-d': 700, 't-e': 100 }
    state.liveSessions = new Set(['t-b', 't-c'])
    state.events = {
      't-b': [
        makeEvent(30, 'assistant/message', 'B third', 30),
        makeEvent(10, 'user/message', 'B first', 10),
        makeEvent(20, 'assistant/message', 'B second', 20),
      ],
      't-c': [
        makeEvent(15, 'assistant/message', 'C second', 15),
        makeEvent(5, 'user/message', 'C first', 5),
      ],
      't-a': [
        makeEvent(1, 'user/message', 'A one', 1),
        makeEvent(2, 'user/message', 'A two', 2),
        makeEvent(3, 'user/message', 'A three', 3),
        makeEvent(4, 'user/message', 'A four', 4),
        makeEvent(5, 'user/message', 'A five', 5),
        makeEvent(6, 'user/message', 'A six', 6),
        makeEvent(7, 'user/message', 'A seven', 7),
      ],
      't-d': [],
      't-e': [makeEvent(2, 'user/message', 'E first', 2)],
    }
    state.starts = {
      't-a': [0],
      't-b': [0],
      't-c': [0],
      't-d': [0],
      't-e': [0],
    }
    state.titles = {
      't-a': { title: 'Alpha time', eventSeq: 8, updatedAt: 500 },
      't-b': { title: 'Beta time', eventSeq: 31, updatedAt: 900 },
      't-c': { title: 'Gamma time', eventSeq: 16, updatedAt: 800 },
      't-d': { title: 'Delta time', eventSeq: 1, updatedAt: 700 },
      't-e': { title: 'Epsilon time', eventSeq: 3, updatedAt: 100 },
    }
    state.failSearchSessions = false
    state.failEventSessions.clear()
    state.ignoreEventLimit = false
    resetCalls()
  }

  host.apply(fakeCtx)
  check(routes.length === 1, 'apply 注册 1 条路由')
  const route = routes[0]
  check(route?.kind === 'prefix', '路由 kind = prefix')
  check(route?.path === '/search-jump/api', '路由 path = /search-jump/api')
  check(typeof route?.handler === 'function', '路由带 handler')

  async function call (url, method = 'GET', headers) {
    const res = makeResponse()
    await route.handler({ method, url, headers }, res)
    let json = null
    try { json = JSON.parse(res.state.body) } catch { /* 保留 null */ }
    return { res, json }
  }

  function typeFilterOf (request) {
    const filter = (request?.eventFilters ?? request?.filters ?? [])
      .find((entry) => entry.kind === 'type')
    return Array.isArray(filter?.values) ? filter.values : []
  }

  // ================================================================ 相关度回归
  section('Host · sort=relevance 回归（v0.2）')
  setDialogScenario()

  const multi = await call('/search-jump/api/search?view=grouped&q=alpha&limit=5&perSession=3&sort=relevance')
  check(multi.res.state.status === 200, '相关度搜索返回 200')
  check(multi.json?.ok === true, '相关度搜索返回 ok:true')
  check(multi.json?.sort === 'relevance', '响应回显 sort=relevance')
  check(multi.json?.hasMore === false && multi.json?.nextCursor === null, '相关度模式不分页')
  check(multi.json?.total === 5 && multi.json?.hits?.length === 5, 'limit=5 返回 5 条命中')
  check(multi.json?.groups?.length === 2, '命中按会话分成 2 组')
  check(multi.json.groups[0]?.sessionId === 's-b', '整体顺序沿用 searchSessions 候选顺序')
  check(multi.json.groups[1]?.hits?.length === 3, 's-a 保留 3 条命中')
  check(
    multi.json.groups[1].hits.map((hit) => hit.turn).join(',') === '1,2,3',
    '相关度模式组内按 turn 升序',
  )
  check(
    multi.json.hits.map((hit) => hit.sessionId).join(',') === 's-b,s-b,s-a,s-a,s-a',
    '扁平 hits 按会话连续排列',
  )
  check(multi.json.hits.every((hit) => (
    typeof hit.sessionId === 'string' && typeof hit.title === 'string' &&
    Number.isFinite(hit.eventSeq) && Number.isFinite(hit.turn) &&
    typeof hit.role === 'string' && typeof hit.snippet === 'string'
  )), '每条命中字段齐全')
  check(state.calls.events.every((request) => request.limit === 3), 'searchEvents 收到 perSession=3')

  const capped = await call('/search-jump/api/search?view=grouped&q=alpha&limit=3&perSession=2&sort=relevance')
  check(capped.json?.total === 3, 'limit=3 时结果条目数被截到 3')
  check(capped.json?.groups?.length === 2, '截断后仍保留会话分组')

  resetCalls()
  const perSessionHigh = await call('/search-jump/api/search?view=grouped&q=alpha&limit=1&perSession=99&sort=relevance')
  check(perSessionHigh.json?.perSession === 50, 'perSession=99 夹到 50（v0.4 上限）')
  check(state.calls.events[0]?.limit === 50, 'searchEvents 收到 limit=50')
  check(perSessionHigh.json?.total === 1, 'limit=1 只返回 1 条')

  resetCalls()
  const perSessionLow = await call('/search-jump/api/search?view=grouped&q=alpha&limit=1&perSession=0&sort=relevance')
  check(perSessionLow.json?.perSession === 1, 'perSession=0 夹到 1')
  check(state.calls.events[0]?.limit === 1, 'searchEvents 收到 limit=1')

  resetCalls()
  const perSessionDefault = await call('/search-jump/api/search?view=grouped&q=alpha&limit=1&sort=relevance')
  check(perSessionDefault.json?.perSession === 20, 'perSession 默认 = 20')
  check(state.calls.events[0]?.limit === 20, 'searchEvents 默认 limit=20')

  resetCalls()
  const perSessionBad = await call('/search-jump/api/search?view=grouped&q=alpha&limit=2&perSession=abc&sort=relevance')
  check(perSessionBad.json?.perSession === 20, 'perSession 非法值回退 20')

  resetCalls()
  state.ignoreEventLimit = true
  const forcedCap = await call('/search-jump/api/search?view=grouped&q=alpha&limit=10&perSession=2&sort=relevance')
  check(
    Array.isArray(forcedCap.json?.groups) &&
      forcedCap.json.groups.every((group) => group.hits.length <= 2),
    '后端返回超额命中时仍按 perSession 截断',
  )
  state.ignoreEventLimit = false

  resetCalls()
  const dialogScope = await call('/search-jump/api/search?view=grouped&q=alpha&limit=3&scope=dialog&sort=relevance')
  const dialogTypes = typeFilterOf(state.calls.sessions.at(-1))
  check(
    dialogTypes.includes('user/message') && dialogTypes.includes('assistant/message') &&
      !dialogTypes.includes('tool/call'),
    'scope=dialog 只查 user/assistant',
  )
  check(dialogScope.json?.scope === 'dialog', '响应回显 scope=dialog')

  resetCalls()
  const allScope = await call('/search-jump/api/search?view=grouped&q=alpha&limit=3&scope=all&sort=relevance')
  const allTypes = typeFilterOf(state.calls.sessions.at(-1))
  check(
    ['tool/call', 'tool/result', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start']
      .every((type) => allTypes.includes(type)),
    'scope=all 包含全部 tool/* 事件类型',
  )
  check(
    typeFilterOf(state.calls.events.at(-1)).join(',') === allTypes.join(','),
    'searchEvents 使用相同类型过滤器',
  )
  check(allScope.json?.scope === 'all', '响应回显 scope=all')

  resetCalls()
  const badScope = await call('/search-jump/api/search?view=grouped&q=alpha&limit=3&scope=bogus&sort=relevance')
  check(badScope.json?.scope === 'dialog', '非法 scope 回退 dialog')
  check(!typeFilterOf(state.calls.sessions.at(-1)).includes('tool/call'), '非法 scope 使用 dialog 过滤器')

  resetCalls()
  const titleScope = await call('/search-jump/api/search?view=grouped&q=BETA&limit=5&scope=title&sort=relevance')
  check(state.calls.sessions.length === 0, '相关度标题模式不调用 searchSessions')
  check(state.calls.lists === 1, '相关度标题模式调用 listSessions')
  const titleHit = titleScope.json?.hits?.[0] ?? {}
  check(titleHit.sessionId === 's-b' && titleHit.title === 'Beta session', '标题包含匹配且大小写不敏感')
  check(titleHit.role === 'title' && titleHit.turn === 0, '标题命中 role=title、turn=0')
  check(titleHit.eventSeq === 26 && titleHit.snippet === 'Beta session', '标题命中带 eventSeq 与 snippet')

  resetCalls()
  const titleMiss = await call('/search-jump/api/search?view=grouped&q=zzz&limit=5&scope=title&sort=relevance')
  check(titleMiss.json?.ok === true && titleMiss.json?.hits?.length === 0, '标题无匹配返回空')

  state.failSearchSessions = true
  const failed = await call('/search-jump/api/search?view=grouped&q=boom&sort=relevance')
  check(failed.res.state.status === 200 && failed.json?.ok === false, 'searchSessions 故障返回 ok:false')
  check(failed.json?.error?.message === '模拟后端故障', '错误消息透传')
  state.failSearchSessions = false

  state.failEventSessions.add('s-a')
  const isolated = await call('/search-jump/api/search?view=grouped&q=alpha&limit=5&perSession=3&sort=relevance')
  check(isolated.json?.ok === true, '单会话 searchEvents 失败时整体仍 ok')
  check(
    Array.isArray(isolated.json?.groups) &&
      isolated.json.groups.every((group) => group.sessionId !== 's-a') &&
      isolated.json.groups.some((group) => group.sessionId === 's-b'),
    '失败会话被跳过，其余结果保留',
  )
  state.failEventSessions.clear()

  // ============================================================== 命中级分页
  section('Host · sort=time 命中级分页')

  /** 单会话 30 条命中的夹具；事件数组故意打乱，用来验证 Host 会按时间重排。 */
  function setHitScenario () {
    const order = []
    for (let seq = 30; seq > 0; seq -= 2) order.push(seq)
    for (let seq = 29; seq > 0; seq -= 2) order.push(seq)
    state.records = [makeRecord('h-big', 'C:/big', 10)]
    state.updatedAt = { 'h-big': 900 }
    state.events = {
      'h-big': order.map((seq) => makeEvent(
        seq,
        seq % 2 === 0 ? 'user/message' : 'assistant/message',
        'hit ' + seq,
        seq * 1000,
      )),
    }
    state.starts = { 'h-big': [0] }
    state.titles = { 'h-big': { title: 'Hit big', eventSeq: 31, updatedAt: 900 } }
    state.candidates = []
    state.liveSessions.clear()
    state.failSearchSessions = false
    state.failEventSessions.clear()
    state.ignoreEventLimit = false
    state.maxEventLimit = 100
    resetCalls()
    host.__test.clearCaches()
  }

  /** 多会话夹具：c-a 5 条（最新）、c-b 3 条、c-c 1 条。 */
  function setCrossScenario () {
    state.records = [
      makeRecord('c-a', 'C:/a', 30),
      makeRecord('c-b', 'C:/b', 20),
      makeRecord('c-c', 'C:/c', 10),
    ]
    state.updatedAt = { 'c-a': 300, 'c-b': 200, 'c-c': 100 }
    state.events = {
      'c-a': [1, 2, 3, 4, 5].map((seq) => makeEvent(seq, 'user/message', 'a ' + seq, seq * 10)),
      'c-b': [1, 2, 3].map((seq) => makeEvent(seq, 'user/message', 'b ' + seq, seq * 10)),
      'c-c': [makeEvent(1, 'user/message', 'c 1', 10)],
    }
    state.starts = { 'c-a': [0], 'c-b': [0], 'c-c': [0] }
    state.titles = {
      'c-a': { title: 'A cross', eventSeq: 6, updatedAt: 300 },
      'c-b': { title: 'B cross', eventSeq: 4, updatedAt: 200 },
      'c-c': { title: 'C cross', eventSeq: 2, updatedAt: 100 },
    }
    state.candidates = []
    state.liveSessions.clear()
    state.failSearchSessions = false
    state.failEventSessions.clear()
    state.ignoreEventLimit = false
    state.maxEventLimit = 100
    resetCalls()
    host.__test.clearCaches()
  }

  /** 反复跟随 nextCursor 直到 hasMore=false。 */
  async function drain (baseUrl, guardLimit = 40) {
    const pages = []
    let cursor = null
    for (let guard = 0; guard < guardLimit; guard += 1) {
      const url = cursor === null ? baseUrl : baseUrl + '&cursor=' + encodeURIComponent(cursor)
      const body = await call(url)
      pages.push(body.json)
      if (body.json?.hasMore !== true) return pages
      check(
        typeof body.json?.nextCursor === 'string' && body.json.nextCursor !== '',
        `第 ${pages.length} 页给出 nextCursor`,
      )
      if (typeof body.json?.nextCursor !== 'string') return pages
      cursor = body.json.nextCursor
    }
    check(false, '分页在守卫上限内结束（疑似死循环）')
    return pages
  }

  function seqsOf (pages) {
    return pages.flatMap((page) => (page?.hits ?? []).map((hit) => hit.eventSeq))
  }

  // —— 不变式：30 条命中、pageSize=6，分 5 页拉完，不重不漏 ——
  setHitScenario()
  const hitPages = await drain('/search-jump/api/search?view=grouped&q=hit&pageSize=6&perSession=20&scanLimit=20')
  const hitSeqs = seqsOf(hitPages)
  check(hitPages.length === 5, '30 条命中分 5 页拉完')
  check(hitSeqs.length === 30, '五页合计 30 条命中')
  check(new Set(hitSeqs).size === 30, '五页命中无重复（并集等于全集）')
  check(
    hitSeqs.join(',') === Array.from({ length: 30 }, (_, index) => 30 - index).join(','),
    '会话内按事件时间/seq 倒序（后端返回的是相关度乱序）',
  )
  check(
    hitPages[0].hits.map((hit) => hit.eventSeq).join(',') === '30,29,28,27,26,25',
    '第一页是更新的 6 条',
  )
  check(
    hitPages.at(-1).hits.map((hit) => hit.eventSeq).join(',') === '6,5,4,3,2,1',
    '最后一页是更早的 6 条',
  )
  check(hitPages.every((page) => page?.hits?.length === 6), '每页正好 6 条命中')
  check(hitPages.at(-1)?.hasMore === false && hitPages.at(-1)?.nextCursor === null, '最后一页 hasMore=false')
  check(hitPages.every((page) => page?.scanned === 1), '每页只扫描 1 个会话')
  check(
    state.calls.events.filter((request) => request.sessionId === 'h-big').length === 1,
    '同一会话跨 5 页只查 1 次 searchEvents（LRU 复用）',
  )
  check(
    state.calls.events.every((request) => (request.limit ?? 0) <= 100),
    'searchEvents 的 limit 不超过后端 maxLimit=100',
  )

  // —— cursor 结构：版本 / 签名 / 锚点 / 会话内偏移 ——
  const decodeOf = (text) => JSON.parse(Buffer.from(text, 'base64url').toString('utf8'))
  const hitCursor = decodeOf(hitPages[0].nextCursor)
  check(hitCursor.v === 4, 'cursor 版本 = 4（v0.5 起带 view）')
  check(hitCursor.view === 'grouped', 'grouped cursor 记录 view=grouped')
  check(typeof hitCursor.sig === 'string' && hitCursor.sig.includes('"hit"'), 'cursor 记录查询签名')
  check(hitCursor.anchor?.id === 'h-big', 'cursor 锚点 = 当前会话')
  check(
    hitCursor.pending?.[0]?.[0] === 'h-big' && hitCursor.pending[0][1] === 6,
    'cursor 记录会话内已返回命中偏移 = 6',
  )

  // —— cursor 签名：q/scope/sort/pageSize/perSession 任一变化都重置 ——
  const sigCursor = encodeURIComponent(hitPages[0].nextCursor)
  const sigQuery = await call('/search-jump/api/search?view=grouped&q=other&pageSize=6&perSession=20&cursor=' + sigCursor)
  check(
    sigQuery.json?.cursorReset === true && sigQuery.json?.hits?.[0]?.eventSeq === 30,
    '查询词变化 → cursorReset 并回到首屏',
  )
  const sigPage = await call('/search-jump/api/search?view=grouped&q=hit&pageSize=7&perSession=20&cursor=' + sigCursor)
  check(
    sigPage.json?.cursorReset === true && sigPage.json?.hits?.[0]?.eventSeq === 30,
    'pageSize 变化 → 重置到首屏',
  )
  const sigPer = await call('/search-jump/api/search?view=grouped&q=hit&pageSize=6&perSession=21&cursor=' + sigCursor)
  check(sigPer.json?.cursorReset === true && sigPer.json?.hits?.[0]?.eventSeq === 30, 'perSession 变化 → 重置到首屏')
  const sigScope = await call('/search-jump/api/search?view=grouped&q=hit&pageSize=6&perSession=20&scope=all&cursor=' + sigCursor)
  check(sigScope.json?.cursorReset === true, 'scope 变化 → 重置')
  const sigRelevance = await call('/search-jump/api/search?view=grouped&q=hit&sort=relevance&cursor=' + sigCursor)
  check(
    sigRelevance.json?.cursorReset === true && sigRelevance.json?.nextCursor === null,
    'sort 变化 → 重置；相关度模式不分页',
  )
  const sigBroken = await call('/search-jump/api/search?view=grouped&q=hit&pageSize=6&perSession=20&cursor=not-a-cursor')
  check(sigBroken.json?.cursorReset === true && sigBroken.json?.ok === true, '非法 cursor 安全重置')
  check(sigBroken.json?.hits?.[0]?.eventSeq === 30, '非法 cursor 从第一页开始')

  // —— LRU：同参重放不重复查，会话修订变化才失效 ——
  setHitScenario()
  const lruFirst = await call('/search-jump/api/search?view=grouped&q=hit&pageSize=6&perSession=20')
  resetCalls()
  const lruSecond = await call('/search-jump/api/search?view=grouped&q=hit&pageSize=6&perSession=20')
  check(state.calls.events.length === 0, '同参重放命中 LRU：0 次 searchEvents')
  check(
    seqsOf([lruFirst.json]).join(',') === seqsOf([lruSecond.json]).join(','),
    'LRU 命中后首屏结果一致',
  )
  state.updatedAt['h-big'] = 950
  resetCalls()
  await call('/search-jump/api/search?view=grouped&q=hit&pageSize=6&perSession=20')
  check(
    state.calls.events.filter((request) => request.sessionId === 'h-big').length === 1,
    '会话修订（updatedAt）变化后缓存失效并重查',
  )

  // —— LRU 容量 / TTL / 淘汰顺序（直接操作内部缓存） ——
  const constants = host.__test.constants
  check(constants.sessionHitCacheMax === 200, 'LRU 容量常量 = 200')
  check(constants.sessionHitTtlMs === 10 * 60 * 1000, 'LRU TTL 常量 = 10 分钟')
  host.__test.clearCaches()
  for (let index = 0; index < 250; index += 1) {
    host.__test.cachePut('cap-' + index, {
      at: Date.now(), fingerprint: 'f', hits: [], complete: true, truncated: false, cwd: '',
    })
  }
  check(host.__test.sessionHitCache.size === 200, 'LRU 写入 250 条后只保留 200 条')
  check(host.__test.sessionHitCache.has('cap-0') === false, 'LRU 淘汰最久未用条目')
  check(host.__test.sessionHitCache.has('cap-249') === true, 'LRU 保留最新条目')
  host.__test.cacheGet('cap-50')
  host.__test.cachePut('cap-new', {
    at: Date.now(), fingerprint: 'f', hits: [], complete: true, truncated: false, cwd: '',
  })
  check(
    host.__test.sessionHitCache.has('cap-51') === false && host.__test.sessionHitCache.has('cap-50') === true,
    'cacheGet 刷新 LRU 顺序',
  )

  // —— 最大遍历事件数保护 ——
  setHitScenario()
  const budgetPages = await drain('/search-jump/api/search?view=grouped&q=hit&pageSize=25&perSession=20&maxEvents=1')
  const budgetSeqs = seqsOf(budgetPages)
  check(budgetPages[0]?.hits?.length === 20, 'maxEvents=1 时首屏按 perSession=20 收口')
  check(budgetPages[0]?.hasMore === true && typeof budgetPages[0]?.nextCursor === 'string', '预算耗尽仍给 nextCursor')
  check(budgetPages[0]?.scannedEvents === 30, 'scannedEvents 记录本次实际遍历的命中数')
  check(budgetSeqs.length === 30 && new Set(budgetSeqs).size === 30, '预算耗尽后继续跟随 cursor 仍拿全 30 条')

  setCrossScenario()
  const scanBudget = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=25&perSession=20&maxEvents=1')
  check(scanBudget.json?.hits?.length === 5, 'maxEvents 保护：预算耗尽后不再扫描后续会话')
  check(scanBudget.json?.hasMore === true && scanBudget.json?.scanned === 1, '预算耗尽：只扫描 1 个会话且有续页')
  const scanBudgetRest = await drain('/search-jump/api/search?view=grouped&q=alpha&pageSize=25&perSession=20&scanLimit=20')
  check(seqsOf(scanBudgetRest).length === 9, '下一轮（预算重置）能拿全 3 个会话共 9 条')

  // —— 跨会话切页：一页可跨多个会话，perSession 只限单页内单会话占比 ——
  setCrossScenario()
  const crossPages = await drain('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20')
  const crossIds = crossPages.flatMap((page) => (page?.hits ?? []).map((hit) => hit.sessionId + '#' + hit.eventSeq))
  check(crossPages.length === 3, 'pageSize=3 时 9 条命中分 3 页')
  check(crossIds.length === 9 && new Set(crossIds).size === 9, '跨会话分页无重复、无遗漏')
  check(
    crossPages.every((page) => (page?.groups ?? []).every((group) => group.hits.length <= 2)),
    '单页内同一会话最多 perSession=2 条',
  )
  check(
    crossPages[0]?.groups?.map((group) => group.sessionId).join(',') === 'c-a,c-b',
    '组间按 updatedAt 倒序（c-a 300 > c-b 200）',
  )
  check(
    crossPages.every((page) => (page?.groups ?? []).every((group) => (
      group.hits.every((hit, index) => index === 0 || (hit.time < group.hits[index - 1].time))
    ))),
    '组内按事件时间倒序',
  )
  check(
    crossPages.flatMap((page) => (page?.groups ?? []).map((group) => group.sessionId)).join(',') ===
      'c-a,c-b,c-a,c-b,c-a,c-b,c-c',
    '同一会话的后续命中追加在原组之后，不重复组头',
  )

  // —— 跨页续拉后：每个会话的命中按“到达顺序”拼接仍严格时间倒序 ——
  const perSessionArrival = new Map()
  for (const page of crossPages) {
    for (const group of page?.groups ?? []) {
      const list = perSessionArrival.get(group.sessionId) ?? []
      for (const hit of group.hits) list.push(hit)
      perSessionArrival.set(group.sessionId, list)
    }
  }
  const strictlyNewestFirst = (hits) => hits.every((hit, index) => index === 0 || (
    hit.time < hits[index - 1].time ||
    (hit.time === hits[index - 1].time && hit.eventSeq < hits[index - 1].eventSeq)
  ))
  check(
    [...perSessionArrival.values()].every(strictlyNewestFirst),
    '跨页续拉后每个会话仍严格时间倒序（含同 time 按 seq 倒序）',
  )
  check(
    perSessionArrival.get('c-a')?.map((hit) => hit.eventSeq).join(',') === '5,4,3,2,1',
    '跨页拼接后 c-a 为 5,4,3,2,1（新→旧）',
  )
  check(
    perSessionArrival.get('c-b')?.map((hit) => hit.eventSeq).join(',') === '3,2,1',
    '跨页拼接后 c-b 为 3,2,1（新→旧）',
  )
  check(
    crossPages[0].hits.map((hit) => hit.sessionId + '#' + hit.eventSeq).join(',') === 'c-a#5,c-a#4,c-b#3',
    '首屏先给每个会话最新的命中',
  )

  // —— 同一时间戳：按 seq 倒序，跨页仍有序 ——
  state.records = [makeRecord('tie', 'C:/tie', 10)]
  state.updatedAt = { tie: 900 }
  state.events = {
    tie: [
      makeEvent(1, 'user/message', 'tie 1', 1000),
      makeEvent(2, 'assistant/message', 'tie 2', 2000),
      makeEvent(3, 'user/message', 'tie 3', 2000),
      makeEvent(4, 'assistant/message', 'tie 4', 500),
    ],
  }
  state.starts = { tie: [0] }
  state.titles = { tie: { title: 'Tie session', eventSeq: 5, updatedAt: 900 } }
  state.candidates = []
  state.liveSessions.clear()
  state.failSearchSessions = false
  state.failEventSessions.clear()
  state.ignoreEventLimit = false
  state.maxEventLimit = 100
  resetCalls()
  host.__test.clearCaches()
  const tiePages = await drain('/search-jump/api/search?view=grouped&q=tie&pageSize=2&perSession=2&scanLimit=10')
  const tieSeqs = seqsOf(tiePages)
  check(tieSeqs.join(',') === '3,2,1,4', '同一 time 按 seq 倒序，整体仍为新→旧')
  check(tiePages.length === 2 && tiePages[0].hits.length === 2, '同时间戳场景分 2 页、每页 2 条')

  // —— 会话删除：锚点会话消失后跳到更旧的会话，不报错不重复 ——
  setCrossScenario()
  const delPage = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20')
  const delCursor = encodeURIComponent(delPage.json.nextCursor)
  state.records = state.records.filter((record) => record.header.id !== 'c-a')
  const delNext = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20&cursor=' + delCursor)
  check(delNext.json?.ok === true, '锚点会话被删除后 cursor 仍可用')
  check((delNext.json?.hits ?? []).every((hit) => hit.sessionId !== 'c-a'), '已删除会话不再返回')
  check((delNext.json?.hits ?? []).some((hit) => hit.sessionId === 'c-b'), '删除后继续返回更旧会话的命中')

  // —— 新会话插到锚点之前：本次分页跳过，不重复 ——
  setCrossScenario()
  const insPage = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20')
  const insCursor = encodeURIComponent(insPage.json.nextCursor)
  state.records.push(makeRecord('c-new', 'C:/new', 40))
  state.updatedAt['c-new'] = 1000
  state.events['c-new'] = [makeEvent(1, 'user/message', 'new 1', 1)]
  const insNext = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20&cursor=' + insCursor)
  check(
    (insNext.json?.hits ?? []).every((hit) => hit.sessionId !== 'c-new'),
    '锚点之前新插入的会话本次分页跳过',
  )
  check(insNext.json?.ok === true, '插入新会话后分页不报错')

  // —— 锚点会话变短：旧偏移安全跳过，不越界不报错 ——
  setCrossScenario()
  const shrinkPage = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20')
  const shrinkCursor = encodeURIComponent(shrinkPage.json.nextCursor)
  state.events['c-a'] = []
  state.updatedAt['c-a'] = 400
  const shrinkNext = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20&cursor=' + shrinkCursor)
  check(shrinkNext.json?.ok === true, '锚点会话命中变少后不报错')
  check((shrinkNext.json?.hits ?? []).every((hit) => hit.sessionId !== 'c-a'), '变短会话的旧偏移被安全跳过')

  // —— 缓存被清空（进程重启 / LRU 淘汰）后继续分页：仍不重复 ——
  setCrossScenario()
  const coldPage = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20')
  const coldCursor = encodeURIComponent(coldPage.json.nextCursor)
  host.__test.clearCaches()
  const coldNext = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20&cursor=' + coldCursor)
  const coldIds = (coldNext.json?.hits ?? []).map((hit) => hit.sessionId + '#' + hit.eventSeq)
  const coldFirstIds = (coldPage.json?.hits ?? []).map((hit) => hit.sessionId + '#' + hit.eventSeq)
  check(coldIds.every((id) => coldFirstIds.includes(id) === false), '缓存清空后续页不与首屏重复')
  check(coldIds.length === 3, '缓存清空后仍按偏移继续取 3 条')

  // —— 锚点会话持续报错：跳过它，不能让 cursor 原地打转 ——
  setCrossScenario()
  const failPage = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20')
  const failCursor = encodeURIComponent(failPage.json.nextCursor)
  host.__test.clearCaches()
  state.failEventSessions.add('c-a')
  const failNext = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=3&perSession=2&scanLimit=20&cursor=' + failCursor)
  check(failNext.json?.ok === true, '锚点会话持续报错时整页仍 ok')
  check(
    (failNext.json?.hits ?? []).every((hit) => hit.sessionId !== 'c-a'),
    '报错会话被跳过，其余会话继续返回',
  )
  check(
    failNext.json?.hasMore === false && (failNext.json?.hits ?? []).length === 3,
    '报错会话不会让分页原地打转（本次直接走到结尾）',
  )
  state.failEventSessions.clear()

  // —— 空页推进：scanLimit=1 时一页只扫一个会话 ——
  setTimeScenario()
  host.__test.clearCaches()
  state.events['t-b'] = []
  state.events['t-c'] = []
  const empty1 = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=1&scanLimit=1')
  check(empty1.json?.groups?.length === 0 && empty1.json?.scanned === 1, '空页只扫描 scanLimit 个会话')
  check(empty1.json?.hasMore === true && typeof empty1.json?.nextCursor === 'string', '空页返回新 cursor')
  const empty2 = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=1&scanLimit=1&cursor=' + encodeURIComponent(empty1.json.nextCursor))
  check(empty2.json?.groups?.length === 0 && empty2.json?.hasMore === true, '连续空页 cursor 继续推进')
  const empty3 = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=1&scanLimit=1&cursor=' + encodeURIComponent(empty2.json.nextCursor))
  check(empty3.json?.groups?.length === 0 && empty3.json?.hasMore === true, '第三个空页仍然只推进 cursor')
  const empty4 = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=1&scanLimit=1&cursor=' + encodeURIComponent(empty3.json.nextCursor))
  check(empty4.json?.groups?.[0]?.sessionId === 't-a', '第四个空页后命中 t-a')

  // —— 标题范围：不查 FTS，一页仍是命中条数 ——
  setTimeScenario()
  host.__test.clearCaches()
  resetCalls()
  const timeTitle = await call('/search-jump/api/search?view=grouped&q=time&scope=title&pageSize=2&scanLimit=10')
  check(state.calls.sessions.length === 0 && state.calls.events.length === 0, '时间序标题模式不查 FTS')
  check(
    timeTitle.json?.groups?.map((group) => group.sessionId).join(',') === 't-b,t-c',
    '标题时间序按 updatedAt 倒序',
  )
  check(timeTitle.json?.hits?.every((hit) => hit.role === 'title' && hit.turn === 0), '标题命中结构正确')
  const titlePages = await drain('/search-jump/api/search?view=grouped&q=time&scope=title&pageSize=2&scanLimit=10')
  const titleIds = titlePages.flatMap((page) => (page?.hits ?? []).map((hit) => hit.sessionId))
  check(titlePages.length === 3, '标题范围 5 条命中分 3 页')
  check(titleIds.length === 5 && new Set(titleIds).size === 5, '标题范围分页不重不漏')
  check(
    titleIds.join(',') === 't-b,t-c,t-d,t-a,t-e',
    '标题范围分页顺序沿用 updatedAt 倒序',
  )
  const hotReadIds = new Set(state.projectionReads.hot.map((read) => read.id))
  const coldReadIds = new Set(state.projectionReads.cache.map((read) => read.id))
  check(
    hotReadIds.has('t-b') && hotReadIds.has('t-c') && hotReadIds.size === 2,
    'rc.4 live 会话走 getProjections 热读',
  )
  check(
    ['t-a', 't-d', 't-e'].every((id) => coldReadIds.has(id)) && coldReadIds.size === 3,
    'rc.4 冷会话走 getProjectionsFromCache（cachedSnapshot 已删除）',
  )
  check(
    [...state.projectionReads.hot, ...state.projectionReads.cache]
      .every((read) => read.keys.length === 1 && read.keys[0] === 'sessionListMetadata'),
    '两种读取都只请求 sessionListMetadata',
  )

  // —— 旧宿主兼容回退：方案支持范围内仍保留 snapshot / cachedSnapshot ——
  setTimeScenario()
  state.legacyProjectionApi = true
  host.__test.clearCaches()
  resetCalls()
  const legacyTitle = await call('/search-jump/api/search?view=grouped&q=time&scope=title&pageSize=2&scanLimit=10')
  check(
    legacyTitle.json?.groups?.map((group) => group.sessionId).join(',') === 't-b,t-c',
    '旧投影接口回退仍按 updatedAt 倒序',
  )
  check(
    state.projectionReads.legacyHot > 0 && state.projectionReads.legacyCache > 0 &&
      state.projectionReads.hot.length === 0 && state.projectionReads.cache.length === 0,
    '旧宿主只走 snapshot / cachedSnapshot 兼容回退',
  )
  state.legacyProjectionApi = false
  resetCalls()

  // —— 默认值与参数夹取 ——
  const clamp = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=999&scanLimit=999&perSession=99&maxEvents=999999')
  check(clamp.json?.pageSize === 100, 'pageSize 夹到 100')
  check(clamp.json?.scanLimit === 200, 'scanLimit 夹到 200')
  check(clamp.json?.perSession === 50, 'perSession 夹到 50')
  check(clamp.json?.maxEvents === 20000, 'maxEvents 夹到 20000')
  const clampLow = await call('/search-jump/api/search?view=grouped&q=alpha&pageSize=0&scanLimit=0&perSession=0&maxEvents=0')
  check(
    clampLow.json?.pageSize === 1 && clampLow.json?.scanLimit === 1 &&
      clampLow.json?.perSession === 1 && clampLow.json?.maxEvents === 1,
    '下限夹取到 1',
  )
  const defaults = await call('/search-jump/api/search?view=grouped&q=alpha')
  check(
    defaults.json?.pageSize === 25 && defaults.json?.perSession === 20 &&
      defaults.json?.scanLimit === 40 && defaults.json?.maxEvents === 2000,
    '分页默认值 pageSize=25 / perSession=20 / scanLimit=40 / maxEvents=2000',
  )
  const badSort = await call('/search-jump/api/search?view=grouped&q=alpha&sort=bogus&pageSize=1')
  check(badSort.json?.sort === 'time', '非法 sort 回退 time')

  const emptyQuery = await call('/search-jump/api/search?view=grouped&q=%20%20&scope=all&perSession=99&cursor=bad')
  check(emptyQuery.json?.ok === true && emptyQuery.json?.hits?.length === 0, '空查询返回空结果')
  check(emptyQuery.json?.scope === 'all' && emptyQuery.json?.perSession === 50, '空查询回显夹取参数')
  check(emptyQuery.json?.cursorReset === true, '空查询也标记非法 cursor')

  // ================================================================ flat 视图
  section('Host · view=flat 时间线（全局倒序 + 整份缓存分片）')

  /**
   * 3 个会话、命中时间交错：a 在 100,400,700…；b 在 200,500,800…；c 在 300,600,900…
   * 全局倒序因此严格交错成 c,b,a,c,b,a…，用来证明跨会话的全局时间序。
   */
  function setFlatScenario (perSessionCount) {
    const count = perSessionCount ?? 10
    const build = (prefix, offset) => Array.from({ length: count }, (_, index) => makeEvent(
      index + 1,
      index % 2 === 0 ? 'user/message' : 'assistant/message',
      prefix + ' ' + (index + 1),
      (index * 3 + offset) * 100,
    ))
    // updatedAt 必须 >= 会话内最晚事件时间，惰性扫描的安全水位才成立：
    // c 的命中最多到 count*300，因此 a/b/c 依次取 count*300+300/+200/+100。
    const latest = count * 300
    state.records = [
      makeRecord('f-a', 'C:/a', 30),
      makeRecord('f-b', 'C:/b', 20),
      makeRecord('f-c', 'C:/c', 10),
    ]
    state.updatedAt = { 'f-a': latest + 300, 'f-b': latest + 200, 'f-c': latest + 100 }
    state.events = {
      'f-a': build('a', 1),
      'f-b': build('b', 2),
      'f-c': build('c', 3),
    }
    state.starts = { 'f-a': [0], 'f-b': [0], 'f-c': [0] }
    state.titles = {
      'f-a': { title: 'Flat A', eventSeq: count + 1, updatedAt: latest + 300 },
      'f-b': { title: 'Flat B', eventSeq: count + 1, updatedAt: latest + 200 },
      'f-c': { title: 'Flat C', eventSeq: count + 1, updatedAt: latest + 100 },
    }
    state.candidates = []
    state.liveSessions.clear()
    state.failSearchSessions = false
    state.failEventSessions.clear()
    state.ignoreEventLimit = false
    state.maxEventLimit = 100
    resetCalls()
    host.__test.clearCaches()
  }

  // —— 默认视图 = flat；全局严格按 time 倒序 ——
  setFlatScenario()
  const flatFirst = await call('/search-jump/api/search?q=alpha&pageSize=100')
  const flatHits = flatFirst.json?.hits ?? []
  check(flatFirst.json?.ok === true && flatFirst.json?.view === 'flat', '默认 view=flat')
  check(flatFirst.json?.groups === undefined, 'flat 响应不返回 groups')
  check(flatHits.length === 30, 'flat 首屏返回全部 30 条命中')
  check(flatFirst.json?.hasMore === false && flatFirst.json?.nextCursor === null, '一页装得下时 hasMore=false')
  check(flatFirst.json?.truncated === false, '未触顶时 truncated=false')
  check(
    flatFirst.json?.totalHits === 30 && flatFirst.json?.scannedSessions === 3,
    'flat 暴露 totalHits=30 / scannedSessions=3',
  )
  check(
    flatHits.every((hit) => (
      typeof hit.sessionId === 'string' && typeof hit.title === 'string' && hit.title !== '' &&
      Number.isFinite(hit.eventSeq) && Number.isFinite(hit.turn) && hit.turn >= 1 &&
      typeof hit.role === 'string' && typeof hit.snippet === 'string' && Number.isFinite(hit.time)
    )),
    'flat 每行字段齐全（含 title/turn）',
  )
  check(
    flatHits.every((hit, index) => index === 0 || hit.time <= flatHits[index - 1].time),
    'flat 全局 time 单调不增',
  )
  check(
    flatHits.map((hit) => hit.sessionId).join(',') === Array.from({ length: 10 }, () => 'f-c,f-b,f-a').join(','),
    'flat 命中跨会话严格交错倒序',
  )
  check(flatHits[0]?.time === 3000 && flatHits[29]?.time === 100, 'flat 从最新 3000 排到最旧 100')

  state.starts['f-c'] = [{ seq: 0, turn: 68 }, { seq: 10, turn: 69 }]
  state.updatedAt['f-c'] = 3060
  const refreshedTurns = await call('/search-jump/api/search?q=alpha&pageSize=100')
  check(refreshedTurns.json?.hits?.find(hit => hit.sessionId === 'f-c' && hit.eventSeq === 10)?.turn === 69,
    '重复查询仍读取当前轮次边界，并使用记录中的真实轮次号')
  setFlatScenario()

  // DSH indexes text and tool-call arguments under the same assistant event.
  setFlatScenario(1)
  state.candidates = [makeCandidate('f-a', 'C:/a')]
  state.records = [makeRecord('f-a', 'C:/a', 30)]
  const toolBlock = { type: 'tool-call', name: 'shell', arguments: 'alpha private-argument' }
  const assistantEvent = (seq, content) => ({ seq, type: 'assistant/message', data: { message: { content } } })
  state.events['f-a'] = [1, 2, 3, 4].map(seq => makeEvent(seq, 'assistant/message', 'alpha private-argument'))
  state.rawEvents['f-a'] = [
    assistantEvent(1, [toolBlock]),
    assistantEvent(2, [{ type: 'reasoning', text: 'alpha' }, toolBlock]),
    assistantEvent(3, [{ type: 'text', text: 'alpha in the answer' }, toolBlock]),
    assistantEvent(4, [{ type: 'text', text: 'Another alpha answer' }]),
  ]
  for (const params of ['view=flat', 'view=grouped', 'sort=relevance&perSession=2']) {
    const dialog = await call('/search-jump/api/search?q=alpha&scope=dialog&' + params)
    const seqs = dialog.json?.hits?.map(hit => hit.eventSeq).sort().join(',')
    check(seqs === '3,4', '正文复核过滤工具参数并补齐后续命中 ' + params)
    check(dialog.json?.hits?.every(hit => !hit.snippet.includes('private-argument')), '摘录只取正文 ' + params)
  }
  const all = await call('/search-jump/api/search?q=alpha&scope=all&view=grouped')
  check(all.json?.hits?.length === 4, '同一会话切到全部模式仍可搜索工具参数')

  // 正文缓存按会话复用：同一种视图下换关键词不再重读整份会话日志。
  await call('/search-jump/api/search?q=alpha&scope=dialog&view=grouped')
  resetCalls()
  await call('/search-jump/api/search?q=Another&scope=dialog&view=grouped')
  check(state.calls.reads === 0, `正文缓存命中：换关键词不重读会话日志（实际读 ${state.calls.reads} 次）`)
  delete state.rawEvents['f-a']
  setFlatScenario()

  // 懒扫描不再依赖 searchSessions 的候选预筛选：候选列表为空/不全也不会漏会话。
  setFlatScenario(2)
  state.candidates = [makeCandidate('f-b', 'C:/b')]
  const noPrefilter = await call('/search-jump/api/search?q=alpha&pageSize=100')
  check(noPrefilter.json?.scannedSessions === 3, '懒扫描不依赖候选预筛选：整份列表都参与扫描')
  check(
    new Set((noPrefilter.json?.hits ?? []).map((hit) => hit.sessionId)).size === 3,
    '候选预筛选不全时仍返回全部会话的命中',
  )
  setFlatScenario()

  // 归档过滤：默认排除归档会话，archived=include 才包含。
  setFlatScenario(2)
  state.archived = new Set(['f-b'])
  const noArchived = await call('/search-jump/api/search?q=alpha&pageSize=100')
  check(
    (noArchived.json?.hits ?? []).every((hit) => hit.sessionId !== 'f-b'),
    '默认不搜索归档会话',
  )
  check(noArchived.json?.archived === 'exclude', '响应回显 archived=exclude')
  const withArchived = await call('/search-jump/api/search?q=alpha&pageSize=100&archived=include')
  check(
    (withArchived.json?.hits ?? []).some((hit) => hit.sessionId === 'f-b'),
    'archived=include 时才包含归档会话',
  )
  check((withArchived.json?.total ?? 0) > (noArchived.json?.total ?? 0), '包含归档后命中更多')
  const titleArchived = await call('/search-jump/api/search?q=Flat&scope=title&archived=include')
  check((titleArchived.json?.hits ?? []).some((hit) => hit.sessionId === 'f-b'), '标题搜索同样尊重 archived 参数')
  state.archived = new Set()
  setFlatScenario()

  // —— 分页切片：30 条分 3 页，不重不漏 ——
  setFlatScenario()
  const flatPages = await drain('/search-jump/api/search?q=alpha&pageSize=10&maxHits=2000&maxSessions=60')
  const flatIds = flatPages.flatMap((page) => (page?.hits ?? []).map((hit) => hit.sessionId + '#' + hit.eventSeq))
  check(flatPages.length === 3, 'flat 30 条命中分 3 页')
  check(flatIds.length === 30 && new Set(flatIds).size === 30, 'flat 分页切片不重不漏')
  check(flatPages.every((page) => page?.hits?.length === 10), 'flat 每页 10 条')
  check(
    flatIds.join(',') === flatHits.map((hit) => hit.sessionId + '#' + hit.eventSeq).join(','),
    'flat 分页拼接顺序与整页顺序一致',
  )
  const flatCursor = decodeOf(flatPages[0].nextCursor)
  check(
    flatCursor.v === 4 && flatCursor.view === 'flat' && flatCursor.offset === 10,
    'flat cursor = (v4, view=flat, offset=10)',
  )
  check(state.calls.events.length === 3, 'flat 整轮 3 页只扫 3 个会话各 1 次 searchEvents')
  check(
    flatPages[1]?.scanned === 0 && flatPages[1]?.scannedEvents === 0,
    'flat 缓存命中页不再扫描会话（scanned=0）',
  )
  check(
    flatPages[0]?.scannedSessions === 3 && flatPages[2]?.scannedSessionsTotal === 3,
    'flat 首页扫描 3 个会话，后续页保留累计扫描数',
  )

  // —— 会话修订变化 → 整份失效重扫 ——
  state.updatedAt['f-a'] = 3400
  resetCalls()
  const flatRebuilt = await call('/search-jump/api/search?q=alpha&pageSize=10')
  check(flatRebuilt.json?.scanned === 3, '会话修订变化 → 整份重扫（scanned=3）')
  check(
    state.calls.events.some((request) => request.sessionId === 'f-a'),
    '变更会话被重新 searchEvents',
  )
  check(
    state.calls.events.every((request) => request.sessionId === 'f-a'),
    '未变更会话仍走单会话 LRU（不重查）',
  )

  // —— 扫描预算：maxSessions 只限制单请求延迟，不再是会话数硬上限 ——
  setFlatScenario()
  const budgetFirst = await call('/search-jump/api/search?q=alpha&pageSize=100&maxSessions=2')
  check(budgetFirst.json?.scannedSessions === 2, 'maxSessions=2：单请求只扫描 2 个会话（扫描预算）')
  check(budgetFirst.json?.truncated === false, '扫描预算耗尽不置 truncated（不影响最终完整性）')
  check(
    budgetFirst.json?.hasMore === true && typeof budgetFirst.json?.nextCursor === 'string',
    '预算耗尽后 hasMore=true 并给出 nextCursor',
  )
  check((budgetFirst.json?.hits?.length ?? 0) < 30, '预算不足时单页少于全量命中')
  const flatBudgetPages = await drain('/search-jump/api/search?q=alpha&pageSize=100&maxSessions=2')
  const budgetIds = flatBudgetPages.flatMap((page) => (page?.hits ?? []).map((hit) => hit.sessionId + '#' + hit.eventSeq))
  check(budgetIds.length === 30 && new Set(budgetIds).size === 30, '扫描预算很小时一路翻到底仍不重不漏')
  check(flatBudgetPages.at(-1)?.hasMore === false && flatBudgetPages.at(-1)?.nextCursor === null, '预算分页最终正常结束')
  check(
    flatBudgetPages.every((page) => (page?.scannedSessions ?? 0) <= 2),
    '每页实际扫描会话数不超过预算',
  )

  setFlatScenario()
  const cappedHits = await call('/search-jump/api/search?q=alpha&pageSize=100&maxHits=7')
  check(cappedHits.json?.truncated === true, 'maxHits 触顶 → truncated=true')
  check(
    cappedHits.json?.hits?.length === 7 && cappedHits.json?.totalHits === 7,
    'maxHits=7 只保留 7 条',
  )
  check(
    cappedHits.json?.hits?.[0]?.time === 3000 && cappedHits.json?.hits?.[6]?.time === 2400,
    'maxHits 截断保留全局最新 7 条',
  )

  // —— 缓存清空 + 带 cursor：从头重建后按 offset 续切 ——
  setFlatScenario()
  const coldPages = await drain('/search-jump/api/search?q=alpha&pageSize=10')
  const coldPage2 = coldPages[1].hits.map((hit) => hit.sessionId + '#' + hit.eventSeq).join(',')
  host.__test.clearCaches()
  const coldResume = await call(
    '/search-jump/api/search?q=alpha&pageSize=10&cursor=' + encodeURIComponent(coldPages[0].nextCursor),
  )
  check(
    coldResume.json?.hits?.map((hit) => hit.sessionId + '#' + hit.eventSeq).join(',') === coldPage2,
    'flat 缓存清空后带 cursor 重建，仍从偏移 10 续切',
  )
  check(coldResume.json?.scanned === 3, 'flat 重建时重新扫描 3 个会话')
  check(coldResume.json?.cursorReset === false, 'flat 正常续页不标记 cursorReset')

  // —— offset 越界 / 签名变化 / 跨视图 cursor：安全重置 ——
  const flatSig = host.__test.cursorSignature({
    sort: 'time', query: 'alpha', scope: 'dialog', view: 'flat', pageSize: 10, perSession: 20,
  })
  const overflowCursor = host.__test.encodeCursor({ sig: flatSig, view: 'flat', offset: 999 })
  check(typeof overflowCursor === 'string', 'flat cursor 可编码')
  const overflow = await call('/search-jump/api/search?q=alpha&pageSize=10&cursor=' + encodeURIComponent(overflowCursor))
  check(overflow.json?.hits?.length === 0 && overflow.json?.hasMore === false, 'flat offset 越界返回空结果且 hasMore=false')
  check(overflow.json?.cursorReset === true, 'flat offset 越界标记 cursorReset')

  const flatSigReset = await call(
    '/search-jump/api/search?q=other&pageSize=10&cursor=' + encodeURIComponent(coldPages[0].nextCursor),
  )
  check(
    flatSigReset.json?.cursorReset === true && flatSigReset.json?.hits?.[0]?.time === 3000,
    'flat 查询词变化 → cursorReset 并回到首屏',
  )

  const groupedCursorIntoFlat = await call(
    '/search-jump/api/search?q=alpha&pageSize=10&cursor=' + encodeURIComponent(hitPages[0].nextCursor),
  )
  check(
    groupedCursorIntoFlat.json?.cursorReset === true && groupedCursorIntoFlat.json?.hits?.[0]?.time === 3000,
    'grouped cursor 传给 flat → 安全重置到首屏',
  )
  const flatCursorIntoGrouped = await call(
    '/search-jump/api/search?view=grouped&q=alpha&pageSize=10&cursor=' + encodeURIComponent(flatPages[0].nextCursor),
  )
  check(
    flatCursorIntoGrouped.json?.cursorReset === true && Array.isArray(flatCursorIntoGrouped.json?.groups),
    'flat cursor 传给 grouped → 安全重置并返回 groups',
  )
  check(flatCursorIntoGrouped.json?.groups?.[0]?.sessionId === 'f-a', 'grouped 会话仍按 updatedAt 倒序')
  check(flatCursorIntoGrouped.json?.truncated === undefined, 'grouped 响应不带 truncated')

  // —— 60 条（3 会话 × 20）一次返回：仍然全局交错倒序 ——
  setFlatScenario(20)
  const flatBig = await call('/search-jump/api/search?q=alpha&pageSize=100')
  const flatBigHits = flatBig.json?.hits ?? []
  check(flatBigHits.length === 60, 'flat 60 条命中一次返回')
  check(
    flatBigHits.map((hit) => hit.sessionId).join(',') === Array.from({ length: 20 }, () => 'f-c,f-b,f-a').join(','),
    'flat 60 条仍严格 c,b,a 交错倒序',
  )
  check(
    flatBigHits.every((hit, index) => index === 0 || hit.time <= flatBigHits[index - 1].time),
    'flat 60 条 time 单调不增',
  )
  check(flatBigHits[0]?.time === 6000 && flatBigHits[59]?.time === 100, 'flat 60 条从 6000 排到 100')

  // —— flat + scope=title：标题命中按会话 updatedAt 倒序进同一数组 ——
  setTimeScenario()
  resetCalls()
  const flatTitle = await call('/search-jump/api/search?q=time&scope=title&pageSize=10')
  check(state.calls.events.length === 0, 'flat 标题范围不查 FTS')
  check(flatTitle.json?.view === 'flat' && flatTitle.json?.groups === undefined, 'flat 标题范围仍是时间线')
  check(flatTitle.json?.hits?.length === 5, 'flat 标题范围返回 5 条命中')
  check(
    flatTitle.json.hits.map((hit) => hit.sessionId).join(',') === 't-b,t-c,t-d,t-a,t-e',
    'flat 标题命中按会话 updatedAt 倒序',
  )
  check(flatTitle.json.hits.every((hit) => hit.role === 'title' && hit.turn === 0), 'flat 标题命中 role=title / turn=0')
  check(
    flatTitle.json.hits[0]?.time === 900 && flatTitle.json.hits[3]?.time === 500,
    'flat 标题命中 time = 会话 updatedAt',
  )

  // —— 相关度模式不受 view 影响 ——
  setDialogScenario()
  const relFlat = await call('/search-jump/api/search?q=alpha&limit=5&perSession=3&sort=relevance&view=flat')
  check(
    relFlat.json?.view === 'grouped' && Array.isArray(relFlat.json?.groups),
    'relevance 不受 view 影响，仍返回 groups',
  )
  check(relFlat.json?.truncated === undefined, 'relevance 响应不带 truncated')

  // —— flat 参数默认值与夹取 ——
  setFlatScenario()
  const flatDefaults = await call('/search-jump/api/search?q=alpha')
  check(
    flatDefaults.json?.view === 'flat' && flatDefaults.json?.maxHits === 2000 &&
      flatDefaults.json?.maxSessions === 40,
    'flat 默认 maxHits=2000 / maxSessions=40（单请求扫描预算）',
  )
  const flatClamp = await call('/search-jump/api/search?q=alpha&maxHits=999999&maxSessions=999999')
  check(flatClamp.json?.maxHits === 20000 && flatClamp.json?.maxSessions === 3000, 'maxHits/maxSessions 上限夹取')
  const flatClampLow = await call('/search-jump/api/search?q=alpha&maxHits=0&maxSessions=0')
  check(flatClampLow.json?.maxHits === 1 && flatClampLow.json?.maxSessions === 1, 'maxHits/maxSessions 下限夹取到 1')
  const badView = await call('/search-jump/api/search?q=alpha&view=bogus&pageSize=5')
  check(badView.json?.view === 'flat', '非法 view 回退 flat')

  // ================================================================ flat 懒扫描
  section('Host · view=flat 懒扫描（0.7.0 安全水位）')

  /**
   * 构造时间序一致的宽松场景：updatedAt 严格倒序且都 >= 会话内最晚命中时间。
   * 前 hitCount 个会话各有 perSession 条命中，其余会话无命中。
   */
  function setLazyFlatScenario (total, hitCount, perSession) {
    const hitsPerSession = perSession ?? 4
    const expected = []
    state.records = []
    state.updatedAt = {}
    state.events = {}
    state.starts = {}
    state.titles = {}
    state.candidates = []
    state.liveSessions.clear()
    state.failSearchSessions = false
    state.failEventSessions.clear()
    state.ignoreEventLimit = false
    state.maxEventLimit = 100
    for (let index = 0; index < total; index += 1) {
      const id = 'l' + String(index).padStart(3, '0')
      const updatedAt = (total - index) * 100000
      state.records.push(makeRecord(id, 'C:/' + id, updatedAt - 50000))
      state.updatedAt[id] = updatedAt
      state.starts[id] = [0]
      state.titles[id] = { title: 'Lazy ' + index, eventSeq: 1, updatedAt }
      if (index < hitCount) {
        state.events[id] = Array.from({ length: hitsPerSession }, (_, at) => makeEvent(
          at + 1,
          at % 2 === 0 ? 'user/message' : 'assistant/message',
          'lazy alpha ' + index + ' ' + (at + 1),
          updatedAt - (at + 1) * 10,
        ))
        for (let at = 0; at < hitsPerSession; at += 1) expected.push(id + '#' + (at + 1))
      } else {
        state.events[id] = []
      }
    }
    resetCalls()
    host.__test.clearCaches()
    return { expected }
  }

  /** 从给定第一页开始按 nextCursor 续拉（用于“中途改数据”的场景）。 */
  async function drainCursor (baseUrl, firstPage, guardLimit) {
    const pages = [firstPage]
    let cursor = firstPage?.nextCursor ?? null
    for (let guard = 0; cursor !== null && guard < (guardLimit ?? 80); guard += 1) {
      const body = await call(baseUrl + '&cursor=' + encodeURIComponent(cursor))
      pages.push(body.json)
      if (body.json?.hasMore !== true) return pages
      cursor = body.json.nextCursor
    }
    return pages
  }

  // —— 1/2/3：200 个会话、120 个有命中，翻到底不漏、不重、严格倒序、首页懒扫描 ——
  const lazy = setLazyFlatScenario(200, 120, 4)
  const lazyPages = await drain(
    '/search-jump/api/search?q=alpha&pageSize=25&maxHits=2000&maxSessions=40',
    60,
  )
  const lazyHits = lazyPages.flatMap((page) => page?.hits ?? [])
  const lazyKeys = lazyHits.map((hit) => hit.sessionId + '#' + hit.eventSeq)
  check(lazyPages.length > 1, '200 个会话按页懒扫描，不是一次性扫完')
  check(lazyKeys.length === lazy.expected.length, `翻到底共 ${lazy.expected.length} 条命中（120 个会话 × 4）`)
  check(new Set(lazyKeys).size === lazyKeys.length, '跨页命中无重复')
  check(
    lazy.expected.every((key) => new Set(lazyKeys).has(key)),
    '命中并集等于全集：超过旧 maxSessions 上限的会话也会出现',
  )
  check(
    lazyHits.every((hit, index) => index === 0 ||
      hit.time < lazyHits[index - 1].time ||
      (hit.time === lazyHits[index - 1].time && hit.eventSeq <= lazyHits[index - 1].eventSeq)),
    '跨页拼接后 time 单调不增（同 time 按 seq 倒序）',
  )
  check(
    lazyPages.at(-1)?.hasMore === false && lazyPages.at(-1)?.nextCursor === null,
    '全部会话扫完且 buffer 清空后 hasMore=false / nextCursor=null',
  )
  check(
    lazyPages.at(-1)?.truncated === false && lazyPages.at(-1)?.totalHits === lazy.expected.length,
    `完整扫完时 truncated=false 且 totalHits=${lazy.expected.length}`,
  )
  check(
    lazyPages[0]?.scannedSessions <= 40 && lazyPages[0]?.scannedSessions < 20,
    `首页只扫描少量会话（实际 ${lazyPages[0]?.scannedSessions} / ${lazyPages[0]?.totalSessions}，预算 40）`,
  )
  check(
    lazyPages[0]?.scannedSessionsTotal === lazyPages[0]?.scannedSessions,
    '首页累计扫描数 = 本次扫描数',
  )
  check(
    lazyPages[1]?.scannedSessionsTotal ===
      lazyPages[0].scannedSessionsTotal + lazyPages[1].scannedSessions,
    `连续翻页不重复扫描（首页 ${lazyPages[0].scannedSessions}、次页 ${lazyPages[1]?.scannedSessions}、累计 ${lazyPages[1]?.scannedSessionsTotal}）`,
  )

  // —— 4：安全水位——第一个会话命中很旧、第二个会话命中较新 ——
  state.records = [
    makeRecord('w-old', 'C:/old', 1),
    makeRecord('w-new', 'C:/new', 2),
  ]
  state.updatedAt = { 'w-old': 100000, 'w-new': 90000 }
  state.events = {
    'w-old': [makeEvent(1, 'user/message', 'alpha old', 100)],
    'w-new': [makeEvent(2, 'assistant/message', 'alpha new', 80000)],
  }
  state.starts = { 'w-old': [0], 'w-new': [0] }
  state.titles = {}
  state.candidates = []
  state.liveSessions.clear()
  resetCalls()
  host.__test.clearCaches()
  const waterFirst = await call('/search-jump/api/search?q=alpha&pageSize=25&maxSessions=1')
  check(
    waterFirst.json?.hits?.length === 0 && waterFirst.json?.hasMore === true,
    '安全水位：未确认更旧的会话之前，先不发出旧命中',
  )
  const waterSecond = await call(
    '/search-jump/api/search?q=alpha&pageSize=25&maxSessions=1&cursor=' +
      encodeURIComponent(waterFirst.json.nextCursor),
  )
  check(
    waterSecond.json?.hits?.map((hit) => hit.sessionId).join(',') === 'w-new,w-old',
    '安全水位下降后按全局时间倒序补齐',
  )
  check(
    waterSecond.json?.hits?.every((hit, index) => index === 0 ||
      hit.time <= waterSecond.json.hits[index - 1].time),
    '安全水位场景跨页仍严格倒序',
  )

  // —— 4b：同 time 跨会话必须等水位降下去，并按 seq 倒序 ——
  state.records = [
    makeRecord('tie-x', 'C:/x', 1),
    makeRecord('tie-y', 'C:/y', 2),
  ]
  state.updatedAt = { 'tie-x': 1000, 'tie-y': 950 }
  state.events = {
    'tie-x': [makeEvent(1, 'user/message', 'alpha tie x', 950)],
    'tie-y': [makeEvent(10, 'assistant/message', 'alpha tie y', 950)],
  }
  state.starts = { 'tie-x': [0], 'tie-y': [0] }
  state.titles = {}
  resetCalls()
  host.__test.clearCaches()
  const tieFirst = await call('/search-jump/api/search?q=alpha&pageSize=25&maxSessions=1')
  check(tieFirst.json?.hits?.length === 0, '同 time 命中在越过水位前不发出')
  const tieSecond = await call(
    '/search-jump/api/search?q=alpha&pageSize=25&maxSessions=1&cursor=' +
      encodeURIComponent(tieFirst.json.nextCursor),
  )
  check(
    tieSecond.json?.hits?.map((hit) => hit.eventSeq).join(',') === '10,1',
    '同 time 跨会话按 seq 倒序（不会先发出 seq 较小的旧页）',
  )

  // —— 状态复用：换 pageSize / 扫描预算仍按 offset 续页，不重置 ——
  setLazyFlatScenario(40, 24, 4)
  const resizeFirst = await call('/search-jump/api/search?q=alpha&pageSize=10&maxSessions=2')
  const resizeSecond = await call(
    '/search-jump/api/search?q=alpha&pageSize=15&maxSessions=8&cursor=' +
      encodeURIComponent(resizeFirst.json.nextCursor),
  )
  check(
    resizeFirst.json?.hits?.length === 8 && resizeFirst.json?.hasMore === true,
    '换页大小前：首页 8 条、hasMore=true',
  )
  check(
    resizeSecond.json?.cursorReset === false && resizeSecond.json?.hits?.length === 15,
    '换 pageSize / maxSessions 不重置 cursor，按 offset 继续切 15 条',
  )

  // —— 缓存清空后 seek，再遇修订重建：已发出的命中仍不会重复 ——
  const seekRevised = setLazyFlatScenario(40, 24, 4)
  const seekFirst = await call('/search-jump/api/search?q=alpha&pageSize=10')
  host.__test.clearCaches()
  const seekSecond = await call(
    '/search-jump/api/search?q=alpha&pageSize=10&cursor=' + encodeURIComponent(seekFirst.json.nextCursor),
  )
  // 第二次请求处于 seek 模式：先消费前 10 条再出 10 条。此时再让会话修订变化。
  state.updatedAt['l000'] += 5000
  const seekPages = await drainCursor('/search-jump/api/search?q=alpha&pageSize=10', seekSecond.json, 40)
  const seekKeys = [seekFirst.json, ...seekPages].flatMap((page) => (page?.hits ?? []).map(
    (hit) => hit.sessionId + '#' + hit.eventSeq,
  ))
  check(
    seekKeys.length === seekRevised.expected.length &&
      new Set(seekKeys).size === seekKeys.length &&
      seekRevised.expected.every((key) => new Set(seekKeys).has(key)),
    '缓存清空 seek + 修订重建后跨页仍不重不漏',
  )

  // —— 空会话列表：安全返回空结果 ——
  state.records = []
  state.events = {}
  state.updatedAt = {}
  state.candidates = []
  resetCalls()
  host.__test.clearCaches()
  const emptyFlat = await call('/search-jump/api/search?q=alpha&pageSize=25')
  check(
    emptyFlat.json?.hits?.length === 0 && emptyFlat.json?.hasMore === false &&
      emptyFlat.json?.nextCursor === null && emptyFlat.json?.scannedSessions === 0,
    '没有会话时 flat 返回空结果且正常结束',
  )

  // —— 5：maxSessions 很小时单页不足 pageSize，但 hasMore=true 且后续页补齐 ——
  const budgetLazy = setLazyFlatScenario(40, 24, 4)
  const budgetLazyPages = await drain('/search-jump/api/search?q=alpha&pageSize=25&maxSessions=2', 60)
  const budgetLazyHits = budgetLazyPages.flatMap((page) => page?.hits ?? [])
  const budgetLazyKeys = budgetLazyHits.map((hit) => hit.sessionId + '#' + hit.eventSeq)
  check(
    budgetLazyPages[0]?.scannedSessions === 2 && budgetLazyPages[0]?.hits?.length === 8,
    `小预算首页只扫 2 个会话、返回 ${budgetLazyPages[0]?.hits?.length} 条（< pageSize 25）`,
  )
  check(budgetLazyPages[0]?.hasMore === true, '小预算首页 hasMore=true，允许继续无限滚动')
  check(budgetLazyPages.length > 1, '小预算需要后续页补齐')
  check(
    budgetLazyKeys.length === budgetLazy.expected.length &&
      new Set(budgetLazyKeys).size === budgetLazyKeys.length &&
      budgetLazy.expected.every((key) => new Set(budgetLazyKeys).has(key)),
    '小预算翻到底后并集完整且无重复',
  )

  // —— 6：扫描中途某会话 updatedAt 变化 → 重建后仍完整、无重复 ——
  const revised = setLazyFlatScenario(200, 120, 4)
  const revisedFirst = await call('/search-jump/api/search?q=alpha&pageSize=25&maxSessions=40')
  check(revisedFirst.json?.scannedSessionsTotal > 0, '修订场景首页已扫描若干会话')
  // 已扫描会话的修订变化：重建时必须跳过已发出的命中。
  state.updatedAt['l000'] += 5000
  const revisedPages = await drainCursor(
    '/search-jump/api/search?q=alpha&pageSize=25&maxSessions=40',
    revisedFirst.json,
    80,
  )
  const revisedKeys = revisedPages.flatMap((page) => (page?.hits ?? []).map(
    (hit) => hit.sessionId + '#' + hit.eventSeq,
  ))
  check(revisedPages[1]?.cursorReset !== true, '修订失效重建后仍按 cursor 续页，不重置客户端列表')
  check(
    revisedKeys.length === revised.expected.length &&
      new Set(revisedKeys).size === revisedKeys.length,
    '修订失效重建后跨页仍不重不漏',
  )
  check(
    revised.expected.every((key) => new Set(revisedKeys).has(key)),
    '修订失效重建后命中并集等于全集',
  )

  // ================================================ 「对话」只搜每轮最终回答
  section('Host · 「对话」只搜每轮最终回答（中间 step 叙述不算正文）')
  {
    // 真实形态：一轮三步，step 的叙述也是 assistant/message，但界面上只有最后那条
    // 才是正文（中间的被收进「已完成，用时 …」的折叠过程分组）。
    const log = [
      { seq: 0, type: 'turn/start', time: 0, data: { turn: 1 } },
      { seq: 1, type: 'user/message', time: 1000, data: { content: [{ type: 'text', text: '开始排查这个闸' }] } },
      {
        seq: 2,
        type: 'assistant/message',
        time: 2000,
        data: { message: { content: [{ type: 'text', text: '中间叙述：先确认闸的位置' }] } },
      },
      { seq: 3, type: 'tool/call', time: 3000, data: { name: 'pwsh' } },
      {
        seq: 4,
        type: 'assistant/message',
        time: 4000,
        data: { message: { content: [{ type: 'text', text: '最终回答：闸已经接上了' }] } },
      },
    ]
    state.records = [makeRecord('s-steps', 'C:/steps', 100)]
    state.candidates = [makeCandidate('s-steps', 'C:/steps')]
    state.starts = { 's-steps': [] }
    state.rawEvents = { 's-steps': log }
    state.events = {
      's-steps': [
        makeEvent(1, 'user/message', '开始排查这个闸', 1),
        makeEvent(2, 'assistant/message', '中间叙述：先确认闸的位置', 2),
        makeEvent(4, 'assistant/message', '最终回答：闸已经接上了', 4),
      ],
    }
    state.updatedAt = { 's-steps': 900 }
    state.titles = { 's-steps': { title: '闸排查', eventSeq: 1, updatedAt: 900 } }
    state.failSearchSessions = false
    state.failEventSessions.clear()
    state.ignoreEventLimit = false
    resetCalls()

    const dialogFlat = await call('/search-jump/api/search?view=flat&q='
      + encodeURIComponent('闸') + '&scope=dialog&limit=10')
    const dialogSeqs = (dialogFlat.json?.hits ?? []).map((hit) => hit.eventSeq)
    check(dialogFlat.json?.ok === true, '范围=dialog：请求成功')
    check(dialogSeqs.includes(4), '范围=dialog：每轮最终回答的命中保留')
    check(dialogSeqs.includes(1), '范围=dialog：用户消息的命中保留')
    check(dialogSeqs.includes(2) === false, '范围=dialog：中间 step 的叙述被过滤（它不显示在界面上）')

    const allFlat = await call('/search-jump/api/search?view=flat&q='
      + encodeURIComponent('闸') + '&scope=all&limit=10')
    const allSeqs = (allFlat.json?.hits ?? []).map((hit) => hit.eventSeq)
    check(allFlat.json?.ok === true, '范围=全部+工具：请求成功')
    check(allSeqs.includes(2), '范围=全部+工具：中间 step 的叙述仍然保留')
    check(allSeqs.length === 3, '范围=全部+工具：三条都保留')
  }

  // ================================================================ health / 防护
  section('Host · health / 跨站防护')
  const health = await call('/search-jump/api/health')
  check(health.json?.ok === true && health.json?.service === 'dsh-search-jump', 'health 可用')
  check(health.json?.version === '0.7.7', 'health 版本 = 0.7.7')
  check(health.json?.defaultSort === 'time', 'health defaultSort=time')
  check(
    health.json?.defaultPageSize === 25 && health.json?.defaultPerSession === 20,
    'health 默认分页参数（pageSize=25 / perSession=20）',
  )
  check(health.json?.defaultScanLimit === 40, 'health defaultScanLimit=40')
  check(health.json?.defaultMaxEvents === 2000, 'health defaultMaxEvents=2000')
  check(
    health.json?.defaultView === 'flat' &&
      Array.isArray(health.json?.views) && health.json.views.join(',') === 'flat,grouped',
    'health 暴露 views=flat,grouped 且 defaultView=flat',
  )
  check(
    health.json?.defaultMaxHits === 2000 && health.json?.maxMaxHits === 20000 &&
      health.json?.defaultMaxSessions === 40 && health.json?.maxMaxSessions === 3000,
    'health 暴露 flat 上限（maxHits 2000/20000、maxSessions 40/3000）',
  )
  check(
    health.json?.flatCache?.capacity === 10 && health.json?.flatCache?.ttlMs === 300000,
    'health 暴露 flat 查询缓存 容量 10 / TTL 5 分钟',
  )
  check(health.json?.paging === 'hit', 'health paging=hit（命中级分页）')
  check(health.json?.maxSessionHits === 500, 'health maxSessionHits=500')
  check(
    health.json?.sessionHitCache?.capacity === 200 && health.json?.sessionHitCache?.ttlMs === 600000,
    'health 暴露 LRU 容量 200 / TTL 10 分钟',
  )
  check(
    Array.isArray(health.json?.scopes) && ['dialog', 'title', 'all'].every((scope) => health.json.scopes.includes(scope)),
    'health 列出三种 scope',
  )

  const post = await call('/search-jump/api/search?view=grouped&q=x', 'POST')
  check(post.res.state.status === 405, 'POST 返回 405')
  const missing = await call('/search-jump/api/nope')
  check(missing.res.state.status === 404, '未知路径返回 404')

  const crossSite = await call('/search-jump/api/search?view=grouped&q=x', 'GET', { 'sec-fetch-site': 'cross-site' })
  check(crossSite.res.state.status === 403, 'Sec-Fetch-Site: cross-site 返回 403')
  const badOrigin = await call('/search-jump/api/search?view=grouped&q=x', 'GET', {
    origin: 'https://evil.example',
    host: '127.0.0.1:7335',
  })
  check(badOrigin.res.state.status === 403, 'Origin/Host 不一致返回 403')
  const goodOrigin = await call('/search-jump/api/search?view=grouped&q=x', 'GET', {
    origin: 'http://127.0.0.1:7335',
    host: '127.0.0.1:7335',
    'sec-fetch-site': 'same-origin',
  })
  check(goodOrigin.res.state.status === 200, '同源请求放行')
  const noHeaders = await call('/search-jump/api/search?view=grouped&q=x')
  check(noHeaders.res.state.status === 200, '无 Origin/Host（桌面 IPC 桥）放行')
  const fileOrigin = await call('/search-jump/api/search?view=grouped&q=x', 'GET', {
    origin: 'file://',
    host: '127.0.0.1:7335',
  })
  check(fileOrigin.res.state.status === 200, 'Origin: file:// 放行')

  for (const dispose of effects) {
    if (typeof dispose === 'function') dispose()
  }
}

async function runClientChecks () {
  section('Client 半边')
  const source = readFileSync(join(root, 'client.js'), 'utf8')

  const fakeReact = {
    Fragment: 'Fragment',
    createElement: (...args) => ({ type: 'element', args }),
    useState: (initial) => [initial, () => {}],
    useReducer: (reducer, initial) => [initial, () => {}],
    useRef: (initial) => ({ current: initial }),
    useEffect: () => {},
    useCallback: (fn) => fn,
  }

  let plugin = null
  // 捕获客户端 console（诊断日志断言用），避免把插件的 warn 混进自检输出。
  const capturedLogs = []
  const capturedWarns = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load (entry) {
          check(entry.id === 'dsh-search-jump', 'client 注册 id = dsh-search-jump')
          plugin = entry.factory((name) => {
            if (name === 'react') return fakeReact
            throw new Error(`未知模块：${name}`)
          })
        },
      },
    },
    console: {
      log (...args) { capturedLogs.push(args) },
      warn (...args) { capturedWarns.push(args) },
      error (...args) { capturedWarns.push(args) },
    },
    setTimeout,
    clearTimeout,
    Promise,
    AbortController,
    document: undefined,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })

  check(plugin !== null && typeof plugin === 'object', 'factory 返回插件对象')
  check(plugin?.name === 'dsh-search-jump', 'client 插件 name 正确')
  check(Array.isArray(plugin?.inject), 'client 插件 inject 数组存在')
  check(plugin?.inject?.includes('slots') && plugin?.inject?.includes('uiWorkspace'), 'client inject 含 slots/uiWorkspace')
  check(typeof plugin?.apply === 'function', 'client 插件 apply 是函数')

  const registrations = []
  const fakeSlots = {
    inject (name, callback) {
      check(typeof name === 'string' && name !== '', `slots.inject 名称合法：${name}`)
      return callback()
    },
    register (options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  }
  const opened = []
  const fakeCtx = {
    effect (fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get (name) {
      if (name === 'slots') return fakeSlots
      if (name === 'layout') return { selectPanel: () => {} }
      if (name === 'uiWorkspace') return { openSession: (id) => { opened.push(id) } }
      if (name === 'sessions') return { open: (id) => { opened.push(id) } }
      return undefined
    },
  }

  plugin.apply(fakeCtx)
  check(registrations.length === 3, 'apply 注册 3 个 slot')
  const row = registrations.find((item) => item.options.name === 'sidebar.panellist')
  const page = registrations.find((item) => item.options.name === 'main')
  const notice = registrations.find((item) => item.options.name === 'shell.overlay')
  check(row?.options.id === 'dsh-search-jump' && row?.options.label === '搜索跳转', '侧栏行注册正确')
  check(page?.options.key === 'dsh-search-jump', 'main key 正确')
  check(notice?.options.id === 'dsh-search-jump', 'shell.overlay 注册正确')
  check(
    typeof row?.component === 'function' && typeof page?.component === 'function' && typeof notice?.component === 'function',
    '三个注册都带组件',
  )

  const test = plugin?.__test ?? {}
  section('Client · 分组 / 分页辅助')
  check(
    Array.isArray(test.scopeOptions) &&
      test.scopeOptions.map((item) => item.value).join(',') === 'dialog,title,all',
    'Client 提供 dialog/title/all 三档 scope',
  )
  check(test.pageSize === 25, 'Client 每页按命中条数取 25 条')
  check(test.perSession === 20, 'Client perSession = 20（单页内单会话上限）')

  const fallbackGroups = test.groupsFromResponse?.({
    hits: [
      { sessionId: 'a', title: 'A', eventSeq: 1 },
      { sessionId: 'a', title: 'A', eventSeq: 2 },
      { sessionId: 'b', title: 'B', eventSeq: 3 },
    ],
  })
  check(fallbackGroups?.length === 2 && fallbackGroups[0]?.hits?.length === 2, '旧版扁平 hits 能兜底分组')
  const nativeGroups = test.groupsFromResponse?.({
    groups: [{ sessionId: 'a', hits: [{ sessionId: 'a', eventSeq: 1 }] }],
    hits: [{ sessionId: 'a', eventSeq: 1 }],
  })
  check(nativeGroups?.length === 1, '新版 groups 优先')

  const merged = test.mergeGroups?.(
    [
      { sessionId: 'a', title: 'A', hits: [{ sessionId: 'a', eventSeq: 2, role: 'user', time: 20 }] },
      { sessionId: 'b', title: 'B', hits: [{ sessionId: 'b', eventSeq: 1, role: 'user', time: 10 }] },
    ],
    [
      {
        sessionId: 'a',
        title: '',
        hits: [
          { sessionId: 'a', eventSeq: 2, role: 'user', time: 20 },
          { sessionId: 'a', eventSeq: 3, role: 'assistant', time: 30 },
        ],
      },
      { sessionId: 'c', title: 'C', hits: [{ sessionId: 'c', eventSeq: 1, role: 'user', time: 5 }] },
    ],
  )
  check(merged?.length === 3, '同会话分组合并，不重复组头')
  check(merged[0]?.sessionId === 'a' && merged[0]?.hits?.length === 2, '同会话命中去重并追加')
  check(merged[0]?.hits?.map((hit) => hit.eventSeq).join(',') === '2,3', '新页命中追加到已有组末尾')
  check(merged?.map((group) => group.sessionId).join(',') === 'a,b,c', '合并后保持原有组顺序并追加新组')

  // 命中级分页：同一会话的命中会跨页陆续到达，客户端只追加、不重排。
  const grown = test.mergeGroups?.(merged, [
    { sessionId: 'a', title: '', hits: [{ sessionId: 'a', eventSeq: 9, role: 'user', time: 90 }] },
  ])
  check(
    grown?.[0]?.hits?.length === 3 && grown[0]?.hits?.[2]?.eventSeq === 9,
    '后续页命中追加到组末尾，组头计数随之增长',
  )
  check(grown?.[1]?.hits?.length === 1, '其它组不受影响（不被清空或重排）')
  const stable = test.mergeGroups?.(
    [{ sessionId: 'a', hits: [{ sessionId: 'a', eventSeq: 5, role: 'user', time: 50 }] }],
    [{ sessionId: 'a', hits: [{ sessionId: 'a', eventSeq: 4, role: 'user', time: 40 }] }],
  )
  check(
    stable?.[0]?.hits?.map((hit) => hit.eventSeq).join(',') === '5,4',
    '合并只追加不重排（已渲染的行不会跳动）',
  )
  const truncatedMerge = test.mergeGroups?.(
    [{ sessionId: 'a', hits: [{ sessionId: 'a', eventSeq: 1, role: 'user', time: 10 }] }],
    [{ sessionId: 'a', hitTotal: 40, hitTruncated: true, hits: [{ sessionId: 'a', eventSeq: 2, role: 'user', time: 20 }] }],
  )
  check(
    truncatedMerge?.[0]?.hitTotal === 40 && truncatedMerge?.[0]?.hitTruncated === true,
    '组级 hitTotal / hitTruncated 随合并保留',
  )

  check(test.autoContinuePlan?.(0, true, false)?.autoContinue === true, '空页第 1 次自动续拉')

  /* ------------- 去重：同一可见位置 + 用片段上下文锁定那一处 ------------- */
  section('Client 结果去重与落点消歧')

  check(typeof test.dedupeHits === 'function', 'client 暴露 dedupeHits')
  const placeA = { sessionId: 's1', turn: 3, role: 'assistant', eventSeq: 11, snippet: '…甲 关键词 乙…' }
  const placeB = { sessionId: 's1', turn: 3, role: 'assistant', eventSeq: 12, snippet: '…甲 关键词 乙…' }
  const placeOtherTurn = { sessionId: 's1', turn: 4, role: 'assistant', eventSeq: 13, snippet: '…甲 关键词 乙…' }
  check(
    test.dedupeHits([placeA, placeB, placeOtherTurn]).length === 2,
    '同一会话/轮次/角色/片段的重复命中只保留一条',
  )
  check(test.appendHits([placeA], [placeB]).length === 1, 'flat 追加：同一可见位置不再追加')
  check(
    test.mergeGroups([{ sessionId: 's1', hits: [placeA] }], [{ sessionId: 's1', hits: [placeB] }])[0].hits.length === 1,
    '分组跨页：同一可见位置不再追加',
  )
  check(
    test.dedupeHits([
      { sessionId: 's2', turn: 0, role: 'user', eventSeq: 1 },
      { sessionId: 's2', turn: 0, role: 'user', eventSeq: 2 },
    ]).length === 2,
    '没有片段可比时不误合并',
  )

  // 同一对话的多个版本分支（不同 sessionId）都含同一段内容：必须各自保留。
  const branchA = { sessionId: 'branch-1', turn: 3, role: 'assistant', eventSeq: 11, snippet: '…甲 关键词 乙…' }
  const branchB = { sessionId: 'branch-2', turn: 3, role: 'assistant', eventSeq: 11, snippet: '…甲 关键词 乙…' }
  check(test.dedupeHits([branchA, branchB]).length === 2, '同一内容在不同版本分支里各自保留，不跨会话合并')
  check(test.appendHits([branchA], [branchB]).length === 2, 'flat 追加也不跨会话合并')
  check(
    test.mergeGroups([{ sessionId: 'branch-1', hits: [branchA] }], [{ sessionId: 'branch-2', hits: [branchB] }]).length === 2,
    '分组视图里两个版本分支各自成组，不合并',
  )
  check(
    test.dedupeHits([{ sessionId: '', turn: 3, role: 'assistant', eventSeq: 1, snippet: '…甲 关键词 乙…' },
      { sessionId: '', turn: 3, role: 'assistant', eventSeq: 2, snippet: '…甲 关键词 乙…' }]).length === 2,
    '会话身份缺失时不做内容去重（不冒险合并）',
  )

  /** 带文本与几何的假段落：TreeWalker 只认 __text。 */
  function makePassage (text) {
    return {
      __text: text,
      innerText: text,
      getAttribute: () => null,
      getClientRects: () => [{ width: 100, height: 20 }],
      getBoundingClientRect: () => ({ top: 100, bottom: 120, height: 20, width: 300, left: 0, right: 300 }),
      scrollCalls: 0,
      scrollIntoView () { this.scrollCalls += 1 },
      classList: { added: [], removed: [], add (n) { this.added.push(n) }, remove (n) { this.removed.push(n) } },
    }
  }

  /** 假 document：每个元素的文本是一个文本节点，Range 记录偏移并给出几何。 */
  function installTextDom () {
    sandbox.document = {
      querySelector: () => null,
      querySelectorAll: () => [],
      createTreeWalker (element) {
        let done = false
        return {
          nextNode: () => (done || typeof element.__text !== 'string'
            ? null
            : ((done = true), { nodeValue: element.__text })),
        }
      },
      createRange () {
        return {
          setStart (node, at) { this.node = node; this.start = at },
          setEnd (node, at) { this.end = at },
          getBoundingClientRect: () => ({ top: 200, bottom: 220, height: 20, width: 80, left: 0, right: 80 }),
        }
      },
    }
  }

  // 同一段里同一关键词出现两次：按片段上下文挑第二处，而不是第一处。
  installTextDom()
  const multiPassage = makePassage('开头 关键词 甲 中间 关键词 乙 结尾')
  const secondAt = multiPassage.__text.lastIndexOf('关键词')
  const pickedOccurrence = test.bestMatchIn(multiPassage, '关键词', { before: '中间', after: '乙 结尾' })
  check(pickedOccurrence?.range?.start === secondAt, '同一段里按上下文挑中第二处命中')

  // 同一轮里两段都含关键词:按片段上下文挑中含命中的那一段。
  installTextDom()
  const firstPassage = makePassage('关键词 在这里')
  const secondPassage = makePassage('上下文甲 关键词 上下文乙')
  const twoPassageRow = {
    getAttribute: () => null,
    innerText: firstPassage.innerText + ' ' + secondPassage.innerText,
    querySelectorAll: () => [firstPassage, secondPassage],
  }
  check(
    test.matchingPassage(twoPassageRow, { query: '关键词', snippet: '…上下文甲 关键词 上下文乙…' }) === secondPassage,
    '按片段上下文挑中那一段，而不是第一个含关键词的段落',
  )

  // 轮次编号漂移：目标轮的上下文对不上，相邻轮的上下文完全吻合 → 落到相邻轮。
  installTextDom()
  const driftedPassage = makePassage('别的说法 关键词 别的内容')
  const realPassage = makePassage('目标上文 关键词 目标下文')
  const driftedRow = { getAttribute: () => null, innerText: driftedPassage.innerText, querySelectorAll: () => [driftedPassage] }
  const realRow = { getAttribute: () => null, innerText: realPassage.innerText, querySelectorAll: () => [realPassage] }
  const turnScroller = {
    querySelectorAll (selector) {
      const match = /\[data-chat-turn="(\d+)"\]/.exec(selector)
      if (match === null) return []
      const turn = Number(match[1])
      if (turn === 5) return [driftedRow]
      if (turn === 6) return [realRow]
      return []
    },
  }
  const driftHit = { query: '关键词', snippet: '…目标上文 关键词 目标下文…' }
  check(
    test.findTurnRow(turnScroller, 5, driftHit) === realPassage,
    '轮次编号漂移时改落到上下文吻合的相邻轮（不再落到另一个含相同关键词的地方）',
  )
  check(test.findTurnRow(turnScroller, 6, driftHit) === realPassage, '目标轮本身就吻合时不动')

  // 目标轮只有部分吻合（分数 > 0）时不跑去邻轮 —— 片段与 DOM 的措辞差异很常见。
  const partialPassage = makePassage('目标上文 关键词 别的内容')
  const partialRow = {
    getAttribute: () => null,
    innerText: partialPassage.innerText,
    querySelectorAll: () => [partialPassage],
  }
  const partialScroller = {
    querySelectorAll (selector) {
      const match = /\[data-chat-turn="(\d+)"\]/.exec(selector)
      if (match === null) return []
      const turn = Number(match[1])
      if (turn === 5) return [partialRow]
      if (turn === 6) return [realRow]
      return []
    },
  }
  check(
    test.findTurnRow(partialScroller, 5, driftHit) === partialPassage,
    '目标轮只是部分吻合时不改落点（避免又跳到另一个地方）',
  )

  /* -------- 折叠的过程分组：命中藏在里面时先展开，别落到同轮可见的那段 -------- */
  section('Client 落点 · 折叠内容（真实案例：同一轮两个 assistant 事件）')

  check(typeof test.locatePassage === 'function', 'client 暴露 locatePassage')
  check(typeof test.expandCollapsedTurn === 'function', 'client 暴露 expandCollapsedTurn')

  /**
   * 一轮里两条 assistant 消息：一条被收进「已完成，用时 …」的折叠分组，
   * 另一条可见、也含同一个关键词（但上下文不同）。
   */
  function makeCollapsedTurnDom (initiallyExpanded) {
    const state = { expanded: initiallyExpanded === true, clicks: 0 }
    const targetText = '现在把这个闸接到 流式 里，真正发出前替换'
    const wrongText = '流式本来就是关的（streaming_response: false）'

    function paragraph (text, visible) {
      return {
        __text: text,
        innerText: text,
        getAttribute: () => null,
        getClientRects: () => (typeof visible === 'function' ? visible() : (visible ? [{ width: 100, height: 20 }] : [])),
        getBoundingClientRect: () => ({ top: 100, bottom: 120, height: 20, width: 300, left: 0, right: 300 }),
        scrollIntoView () {},
        classList: { added: [], removed: [], add (n) { this.added.push(n) }, remove (n) { this.removed.push(n) } },
      }
    }

    const targetParagraph = paragraph(targetText, () => (state.expanded ? [{ width: 100, height: 20 }] : []))
    const wrongParagraph = paragraph(wrongText, true)
    const header = {
      attributes: { 'aria-expanded': 'false' },
      disabled: false,
      getAttribute (name) { return this.attributes[name] ?? null },
      click () {
        state.clicks += 1
        state.expanded = true
        this.attributes['aria-expanded'] = 'true'
      },
    }
    const groupRow = {
      __text: targetText,
      get innerText () { return state.expanded ? targetText : '' },
      hasAttribute: () => false,
      getAttribute: (name) => (name === 'data-step-process' ? 'true' : null),
      getClientRects: () => [{ width: 100, height: 20 }],
      querySelector: (selector) => (selector === 'button[aria-expanded="false"]' && !state.expanded ? header : null),
      querySelectorAll: () => [targetParagraph],
      getBoundingClientRect: () => ({ top: 100, bottom: 300, height: 200, width: 400, left: 0, right: 400 }),
      scrollIntoView () {},
      classList: { added: [], removed: [], add (n) { this.added.push(n) }, remove (n) { this.removed.push(n) } },
    }
    const wrongRow = {
      __text: wrongText,
      innerText: wrongText,
      hasAttribute: () => false,
      getAttribute: (name) => (name === 'data-chat-flow-kind' ? 'assistant' : null),
      getClientRects: () => [{ width: 100, height: 20 }],
      querySelector: () => null,
      querySelectorAll: () => [wrongParagraph],
      getBoundingClientRect: () => ({ top: 400, bottom: 420, height: 20, width: 400, left: 0, right: 400 }),
      scrollIntoView () {},
      classList: { added: [], removed: [], add (n) { this.added.push(n) }, remove (n) { this.removed.push(n) } },
    }
    const scroller = {
      querySelectorAll (selector) {
        if (selector === '[data-chat-turn="4"]') return [groupRow, wrongRow]
        if (selector === '[data-chat-turn="4"][data-step-process]') return [groupRow]
        return []
      },
    }
    sandbox.document = {
      querySelector: (selector) => (selector === '[data-conversation-scroll]' ? scroller : null),
      querySelectorAll: () => [],
      createTreeWalker (element) {
        let done = false
        return {
          nextNode: () => (done || typeof element.__text !== 'string'
            ? null
            : ((done = true), { nodeValue: element.__text })),
        }
      },
      createRange () {
        return {
          setStart (node, at) { this.node = node; this.start = at },
          setEnd (node, at) { this.end = at },
          getBoundingClientRect: () => ({ top: 200, bottom: 220, height: 20, width: 80, left: 0, right: 80 }),
        }
      },
    }
    const hit = { query: '流式', snippet: '…现在把这个闸接到 流式 里，真正发出前替换…', role: 'assistant' }
    return { scroller, groupRow, wrongRow, targetParagraph, wrongParagraph, state, hit }
  }

  {
    const collapsed = makeCollapsedTurnDom(false)
    const picked = await test.locatePassage(collapsed.scroller, 4, collapsed.hit)
    check(picked === collapsed.targetParagraph, '命中在折叠分组里：展开后落到那一段')
    check(picked !== collapsed.wrongParagraph, '命中在折叠分组里：没有落到同轮可见的另一段')
    check(collapsed.state.clicks === 1, '命中在折叠分组里：确实点开了过程分组')
  }

  {
    const open = makeCollapsedTurnDom(true)
    await test.locatePassage(open.scroller, 4, open.hit)
    check(open.state.clicks === 0, '分组本来就展开时不去点它')
  }

  check(test.autoContinuePlan?.(0, true, false)?.autoContinue === true, '空页第 1 次自动续拉')
  check(test.autoContinuePlan?.(1, true, false)?.autoContinue === true, '空页第 2 次自动续拉')
  const pausedPlan = test.autoContinuePlan?.(2, true, false)
  check(pausedPlan?.autoContinue === false && pausedPlan?.paused === true, '空页第 3 次暂停自动续拉')
  check(test.autoContinuePlan?.(2, true, true)?.emptyStreak === 0, '出现命中后空页计数重置')
  check(test.autoContinuePlan?.(2, false, false)?.paused === false, '没有更多时不显示自动暂停')

  const tracker = test.createRequestTracker?.()
  check(tracker !== null && typeof tracker?.begin === 'function', 'createRequestTracker 可用')
  if (tracker !== null && tracker !== undefined) {
    const firstController = tracker.begin()
    const secondController = tracker.begin()
    check(firstController?.signal?.aborted === true, '新请求 abort 上一个 AbortController')
    check(secondController?.signal?.aborted === false, '新请求自身未 abort')
    tracker.abort()
    check(secondController?.signal?.aborted === true, 'tracker.abort() 取消当前请求')
  }

  /** 在假 React 元素树里按 className 找节点。 */
  function findElements (node, className, found) {
    const list = found ?? []
    if (node === null || typeof node !== 'object') return list
    if (node.type === 'element' && Array.isArray(node.args)) {
      const props = node.args[1]
      if (props && typeof props.className === 'string' && props.className.split(/\s+/).includes(className)) {
        list.push(node)
      }
      for (const child of node.args.slice(2)) {
        if (Array.isArray(child)) {
          for (const item of child) findElements(item, className, list)
        } else {
          findElements(child, className, list)
        }
      }
    }
    return list
  }

  if (typeof test.SearchPage === 'function') {
    const idleTree = test.SearchPage({ onClose: () => {}, onOpenHit: () => {}, onRetryJump: () => {} })
    check(idleTree?.args?.[0] === 'section', 'SearchPage 能构造页面根节点')
    check(findElements(idleTree, 'dsj-scope').length === 3, 'SearchPage 渲染 3 个 scope 按钮')
    check(findElements(idleTree, 'dsj-filter').length === 1, '归档是独立复选框，不混进 scope 按钮组')
    check(findElements(idleTree, 'dsj-sentinel').length === 1, 'SearchPage 渲染底部 sentinel')
    const defaultUseState = fakeReact.useState
    let stateIndex = 0
    const flatRows = [
      { sessionId: 's-1', turn: 1, eventSeq: 1 },
      { sessionId: 's-1', turn: 2, eventSeq: 2 },
      { sessionId: 's-2', turn: 1, eventSeq: 1 },
    ]
    try {
      fakeReact.useState = initial => {
        const index = stateIndex++
        return defaultUseState(index === 5 ? flatRows : index === 9 ? 'done' : initial)
      }
      const flatTree = test.SearchPage({})
      check(JSON.stringify(flatTree).includes('已加载 3 条命中 / 2 个会话'), '时间线计数使用实际命中，并按会话去重')
      check(
        JSON.stringify(flatTree).includes('没有更多了'),
        '时间线视图（无分组）翻完也显示「没有更多了」',
      )

      let truncIndex = 0
      fakeReact.useState = initial => {
        const index = truncIndex++
        return defaultUseState(index === 5 ? flatRows : index === 6 ? true : index === 9 ? 'done' : initial)
      }
      const truncTree = test.SearchPage({})
      const truncText = JSON.stringify(truncTree)
      check(findElements(truncTree, 'dsj-truncated').length === 1, 'truncated=true 时渲染顶部提示')
      check(
        truncText.includes('结果可能不完整') && !truncText.includes('会话数上限'),
        '截断提示只说“结果可能不完整”，不再提会话数上限',
      )
    } finally {
      fakeReact.useState = defaultUseState
    }
    check(findElements(idleTree, 'dsj-retry-banner').length === 0, '无失败状态不渲染重试 banner')

    test.jumpStore.set({
      status: 'failed', sessionId: 's-1', turn: 3, message: '目标轮次未在 15 秒内加载出来', retries: 0,
    })
    const failedTree = test.SearchPage({ onClose: () => {}, onOpenHit: () => {}, onRetryJump: () => {} })
    check(findElements(failedTree, 'dsj-retry-banner').length === 1, '失败状态 SearchPage 渲染重试 banner')
    test.jumpStore.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
  }

  // ---- 跳转算法 ----
  section('Client 跳转算法（假 DOM）')
  /** 一条消息行节点（带滚动/高亮/几何 API 的替身）。 */
  function makeRowNode () {
    return {
      isConnected: true,
      scrollOptions: undefined,
      scrollCalls: 0,
      hasAttribute: () => false,
      getClientRects: () => [{ width: 100, height: 20 }],
      getBoundingClientRect: () => ({ top: 100, bottom: 120, left: 0, right: 100 }),
      scrollIntoView (value) { this.scrollOptions = value; this.scrollCalls += 1 },
      classList: {
        added: [],
        removed: [],
        add (name) { this.added.push(name) },
        remove (name) { this.removed.push(name) },
      },
    }
  }

  function makeFakeDom (options) {
    const settings = options ?? {}
    const targetTurn = settings.turn ?? 3
    const present = settings.present !== false
    const sessionId = settings.sessionId ?? 'session-1'
    const root = { getAttribute: (name) => (name === 'data-conversation-session' ? sessionId : null) }
    const rowNode = makeRowNode()
    const scroller = {
      scrollWrites: 0,
      _scrollTop: 200,
      get scrollTop () { return this._scrollTop },
      set scrollTop (value) { this._scrollTop = value; this.scrollWrites += 1 },
      getBoundingClientRect: () => ({ top: 0, bottom: 500, left: 0, right: 800 }),
      querySelectorAll (selector) {
        if (!present) return []
        return selector === '[data-chat-turn="' + targetTurn + '"]' ? [rowNode] : []
      },
      closest (selector) {
        return selector === '[data-conversation-session]' ? root : null
      },
    }
    const fakeDocument = {
      querySelector (selector) {
        return selector === '[data-conversation-scroll]' ? scroller : null
      },
      querySelectorAll: () => [],
    }
    return { document: fakeDocument, scroller, rowNode }
  }

  const jump = test.jumpToTurn
  check(typeof jump === 'function', 'client 暴露 jumpToTurn')
  check(test.jumpIntervalFor?.(0) === 250 && test.jumpIntervalFor?.(4) === 250, '慢路径前 5 次间隔 250ms')
  check(test.jumpIntervalFor?.(5) === 400, '慢路径第 6 次起间隔 400ms')

  if (typeof jump === 'function') {
    const domHit = makeFakeDom({ sessionId: 'session-1', turn: 3, present: true })
    sandbox.document = domHit.document
    const hitOk = await jump(3, { sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, timeoutMs: 1500 })
    check(hitOk === true, '目标轮次已加载：返回 true')
    check(domHit.rowNode.scrollOptions?.block === 'center', '命中后 scrollIntoView({block:center})')
    check(domHit.rowNode.classList.added.includes('dsj-jump-flash'), '命中后加高亮')
    check(domHit.scroller.scrollWrites === 0, '目标已出现：停止轮询')

    const domPassage = makeFakeDom({ turn: 3 })
    const paragraph = { ...makeRowNode(), innerText: '这里有搜索词' }
    domPassage.rowNode.innerText = '前言 这里有搜索词'
    domPassage.rowNode.querySelectorAll = () => [paragraph]
    sandbox.document = domPassage.document
    check(await jump(3, { initialDelayMs: 0, hit: { query: '搜索词' } }), '跳转到包含原词的段落')
    check(paragraph.scrollCalls === 1 && domPassage.rowNode.scrollCalls === 0, '长消息定位到段落而非整轮')
    paragraph.innerText = 'ＡＢＣ\n   搜索词'
    check(await jump(3, { initialDelayMs: 0, hit: { query: 'abc 搜索词' } }), '允许显示文本换行及全半角差异')
    check(!await jump(3, { initialDelayMs: 0, hit: { query: '另一词' } }), '轮次已加载但没有原词时不报告成功')
    check(test.lastJumpFailure().includes('可见正文中未找到原词'), '缺少可见原词时提示实际落点')

    const domOther = makeFakeDom({ sessionId: 'session-other', turn: 3, present: true })
    sandbox.document = domOther.document
    const otherOk = await jump(3, { sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, maxTries: 2, timeoutMs: 200 })
    check(otherOk === false && domOther.scroller.scrollWrites === 0, '会话不匹配不滚动旧会话')

    const domMissing = makeFakeDom({ turn: 3, present: false })
    sandbox.document = domMissing.document
    const missingOk = await jump(3, { sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, maxTries: 2, timeoutMs: 200 })
    check(missingOk === false && domMissing.scroller.scrollWrites >= 1, '目标缺失持续置顶分页')

    const domFirst = makeFakeDom({ sessionId: 'session-1', turn: 3, present: true })
    sandbox.document = domFirst.document
    await jump(3, { sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, timeoutMs: 1000 })
    const domSecond = makeFakeDom({ sessionId: 'session-1', turn: 4, present: true })
    sandbox.document = domSecond.document
    await jump(4, { sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, timeoutMs: 1000 })
    check(domFirst.rowNode.classList.removed.includes('dsj-jump-flash'), '连续跳转清掉上一个高亮')
    check(domSecond.rowNode.classList.added.includes('dsj-jump-flash'), '新目标重新加高亮')
  }

  /* ---------------------------------- 落点精度：按命中文本对齐 + 漂移校准 */
  section('Client 落点 · 命中文本精确对齐（假 DOM）')

  check(typeof test.findMatchRange === 'function', 'client 暴露 findMatchRange')
  check(typeof test.alignRange === 'function', 'client 暴露 alignRange')
  check(typeof test.revealRow === 'function', 'client 暴露 revealRow')

  // 目标文本停在视口上方 38% 处（锚点），整块居中不再参与。
  const ANCHOR_TOP = 500 * 0.38 - 20 / 2

  if (typeof test.jumpToTurn === 'function' && typeof test.findMatchRange === 'function') {
    /** 一次跳转：段落里一个文本节点，Range 的几何在首次测量后「漂」60px。 */
    function makePreciseDom () {
      const rowNode = {
        innerText: '前言 这里有搜索词 后缀',
        scrollCalls: 0,
        getAttribute: () => null,
        hasAttribute: () => false,
        getClientRects: () => [{ width: 100, height: 20 }],
        getBoundingClientRect: () => ({ top: 100, bottom: 120, left: 0, right: 100 }),
        scrollIntoView () { this.scrollCalls += 1 },
        classList: { added: [], removed: [], add (n) { this.added.push(n) }, remove (n) { this.removed.push(n) } },
      }
      const paragraph = {
        innerText: '前言 这里有搜索词 后缀',
        scrollCalls: 0,
        getAttribute: () => null,
        hasAttribute: () => false,
        getClientRects: () => [{ width: 100, height: 20 }],
        getBoundingClientRect: () => ({ top: 100, bottom: 120, left: 0, right: 100 }),
        scrollIntoView () { this.scrollCalls += 1 },
        classList: { added: [], removed: [], add (n) { this.added.push(n) }, remove (n) { this.removed.push(n) } },
      }
      rowNode.querySelectorAll = () => [paragraph]

      const scroller = {
        scrollHeight: 2600,
        clientHeight: 500,
        _scrollTop: 0,
        scrollWrites: 0,
        get scrollTop () { return this._scrollTop },
        set scrollTop (value) { this._scrollTop = value; this.scrollWrites += 1 },
        getBoundingClientRect: () => ({ top: 0, bottom: 500, height: 500, width: 800, left: 0, right: 800 }),
        querySelectorAll: (selector) => (selector === '[data-chat-turn="3"]' ? [rowNode] : []),
        closest: () => ({ getAttribute: () => 'session-1' }),
      }

      // 命中点上移 60px 之前 / 之后：模拟懒加载把上方内容撑高。
      const state = { physical: 900, reads: 0 }
      const textNode = { nodeValue: '前言 这里有搜索词 后缀' }
      const fakeDocument = {
        querySelector: (selector) => (selector === '[data-conversation-scroll]' ? scroller : null),
        querySelectorAll: () => [],
        createTreeWalker: () => {
          let done = false
          return { nextNode: () => (done ? null : ((done = true), textNode)) }
        },
        createRange: () => ({
          setStart () {},
          setEnd () {},
          getBoundingClientRect () {
            state.reads += 1
            const physical = state.reads > 1 ? state.physical - 60 : state.physical
            const top = physical - scroller.scrollTop
            return { top, bottom: top + 20, height: 20, width: 120, left: 0, right: 120 }
          },
        }),
      }
      return { document: fakeDocument, scroller, rowNode, paragraph, state }
    }

    const precise = makePreciseDom()
    sandbox.document = precise.document
    // 命中句高亮走 CSS Custom Highlight API：这里给一个假的登记表。
    const highlightRegistry = new Map()
    sandbox.CSS = { highlights: highlightRegistry }
    sandbox.Highlight = class { constructor (range) { this.range = range } }
    const preciseOk = await jump(3, {
      sessionId: 'session-1', initialDelayMs: 0, hit: { query: '搜索词' },
    })
    check(preciseOk === true, '命中文本：跳转成功')
    check(highlightRegistry.has('dsj-match'), '命中文本：命中句被登记为文字高亮')
    check(precise.paragraph.scrollCalls === 0, '命中文本：不再用整块 scrollIntoView')
    check(precise.scroller.scrollWrites >= 2, '命中文本：滚动落点被校准过（漂移后重算）')
    const landed = precise.state.physical - 60 - precise.scroller.scrollTop
    check(
      Math.abs(landed - ANCHOR_TOP) <= 2,
      `命中文本：最终停在视口上方约 38%（实测 ${Math.round(landed)}px，锚点 ${Math.round(ANCHOR_TOP)}px）`,
    )
    check(
      precise.paragraph.classList.added.includes('dsj-jump-flash') ||
        precise.rowNode.classList.added.includes('dsj-jump-flash'),
      '命中文本：落点仍然加高亮',
    )
    delete sandbox.CSS
    delete sandbox.Highlight

    // 拿不到文本范围时（换行 / 全半角差异、折叠内容、环境没有 TreeWalker）退回整块居中。
    sandbox.document = { querySelector: () => null, querySelectorAll: () => [] }
    const fallbackRow = {
      scrollCalls: 0,
      getBoundingClientRect: () => ({ top: 100, bottom: 120, left: 0, right: 100 }),
      scrollIntoView () { this.scrollCalls += 1 },
    }
    const fallbackScroller = { getBoundingClientRect: () => ({ top: 0, bottom: 500 }) }
    await test.revealRow(fallbackRow, fallbackScroller, { needle: '搜索词' })
    check(fallbackRow.scrollCalls === 1, '拿不到文本范围：退回整块居中（只滚一次）')
    check(test.findMatchRange(fallbackRow, '') === null, '空命中词不产生文本范围')
  }

  /* --------------------------- 命中句文字高亮：CSS Custom Highlight API */
  section('Client 落点 · 命中句文字高亮（CSS Custom Highlight API）')

  check(typeof test.markMatched === 'function', 'client 暴露 markMatched')
  check(typeof test.clearMatched === 'function', 'client 暴露 clearMatched')
  check(test.highlightName === 'dsj-match', '高亮名固定为 dsj-match（与 ::highlight 规则对应）')

  {
    const registry = new Map()
    sandbox.CSS = { highlights: registry }
    sandbox.Highlight = class { constructor (range) { this.range = range } }
    const fakeRange = { getBoundingClientRect: () => ({ top: 1, bottom: 2, height: 1, width: 1 }) }

    check(test.markMatched(fakeRange) === true, '支持高亮 API：登记命中范围')
    check(registry.size === 1 && registry.get('dsj-match') instanceof sandbox.Highlight, '登记的是 Highlight 实例')
    check(registry.get('dsj-match').range === fakeRange, 'Highlight 里装的是命中的那个 Range')
    check(test.markMatched(null) === false, '没有 Range 时不登记')

    test.clearMatched()
    check(registry.size === 0, '撤掉后登记表为空')
    test.clearMatched()
    check(registry.size === 0, '重复撤掉不出错')

    // 不支持的环境（老 Chromium / 沙箱）：静默跳过，不能把跳转搞崩。
    sandbox.CSS = { highlights: undefined }
    check(test.markMatched(fakeRange) === false, '不支持高亮 API：静默跳过')
    delete sandbox.CSS
    delete sandbox.Highlight
    check(test.markMatched(fakeRange) === false && test.clearMatched() === undefined, '没有 CSS 全局时也不抛错')
  }

  /* ---------------------- 落点确认时长（闪动 / 高亮） ---------------------- */
  section('Client 落点 · 确认时长与「没跳到」提示')

  check(test.highlightMs === 15000, '默认确认时长 15 秒（2 秒 → 6 秒 → 15 秒）')
  check(test.highlightMaxBonusMs === 10000, '慢跳转最多再加 10 秒（上限 25 秒）')
  check(test.noticeDelayMs === 350, '「正在定位」提示延迟 350ms 才出现（避免每次点击都闪一下）')
  const holdNow = Date.now()
  check(test.highlightHoldFor?.(holdNow) === 15000, '刚点开就到位：确认 15 秒')
  check(
    test.highlightHoldFor?.(holdNow - 5000) === 19000,
    '跳了 5 秒才到位：确认时长跟着延长到 19 秒',
  )
  check(test.highlightHoldFor?.(holdNow - 60000) === 25000, '再慢也只延长 10 秒封顶（25 秒）')

  // 落点没进视口（被宿主的滚动覆盖 / 根本没滚进去）：如实返回 false，上层据此提示「没跳到」。
  sandbox.document = { querySelector: () => null, querySelectorAll: () => [] }
  const offscreenRow = {
    scrollCalls: 0,
    getBoundingClientRect: () => ({ top: 900, bottom: 920, left: 0, right: 100 }),
    scrollIntoView () { this.scrollCalls += 1 },
  }
  check(
    await test.revealRow(offscreenRow, { getBoundingClientRect: () => ({ top: 0, bottom: 500, height: 500 }) }, { needle: '搜不到' }) === false,
    '落点没进视口时如实返回 false（不再假装成功）',
  )
  check(offscreenRow.scrollCalls === 2, '落点没进视口时仍然试了两次滚动')

  // —— watchdog：宿主重渲染会把节点换掉，高亮不能因此提前消失 ——
  check(typeof test.flashTick === 'function' && typeof test.stopFlash === 'function', 'client 暴露 flashTick / stopFlash')
  {
    const needle = '搜索词'
    const snippet = '…前言 搜索词 后缀…'
    const newParagraph = {
      __text: '前言 搜索词 后缀',
      innerText: '前言 搜索词 后缀',
      getAttribute: () => null,
      getClientRects: () => [{ width: 100, height: 20 }],
      getBoundingClientRect: () => ({ top: 100, bottom: 120, height: 20, width: 300, left: 0, right: 300 }),
      scrollIntoView () {},
      classList: { added: [], removed: [], add (n) { this.added.push(n) }, remove (n) { this.removed.push(n) } },
    }
    const newRow = {
      innerText: newParagraph.innerText,
      hasAttribute: () => false,
      getAttribute: (name) => (name === 'data-chat-flow-kind' ? 'assistant' : null),
      getClientRects: () => [{ width: 100, height: 20 }],
      querySelectorAll: () => [newParagraph],
    }
    const scroller = { querySelectorAll: (selector) => (selector === '[data-chat-turn="4"]' ? [newRow] : []) }
    sandbox.document = {
      querySelector: (selector) => (selector === '[data-conversation-scroll]' ? scroller : null),
      querySelectorAll: () => [],
      createTreeWalker (element) {
        let done = false
        return {
          nextNode: () => (done || typeof element.__text !== 'string'
            ? null
            : ((done = true), { nodeValue: element.__text })),
        }
      },
      createRange () {
        return {
          setStart () {},
          setEnd () {},
          getBoundingClientRect: () => ({ top: 100, bottom: 120, height: 20, width: 80, left: 0, right: 80 }),
        }
      },
    }
    const detached = {
      isConnected: false,
      classList: { added: [], removed: [], add (n) { this.added.push(n) }, remove (n) { this.removed.push(n) } },
    }
    test.flash(detached, {
      holdMs: 5000, needle, snippet, turn: 4,
      hit: { query: needle, snippet, role: 'assistant' },
    })
    check(detached.classList.added.includes('dsj-jump-flash'), 'flash 先给当时的节点加高亮')
    test.flashTick()
    check(
      newParagraph.classList.added.includes('dsj-jump-flash'),
      '节点被宿主重渲染换掉后，watchdog 把高亮挂回新节点',
    )
    test.stopFlash()
    check(newParagraph.classList.removed.includes('dsj-jump-flash'), 'stopFlash 收掉高亮')

    const aliveRow = {
      isConnected: true,
      classList: { added: [], removed: [], add (n) { this.added.push(n) }, remove (n) { this.removed.push(n) } },
    }
    test.flash(aliveRow, { holdMs: 10 })
    await delay(40)
    test.flashTick()
    check(aliveRow.classList.removed.includes('dsj-jump-flash'), '到了时长上限后 watchdog 收掉高亮')
  }

  /* --------------------------------------------------- 轮次轨道（快路径） */
  section('Client 跳转 · 轮次轨道快路径（假 DOM）')

  check(
    test.railConfig?.tickPx === 10 && test.railConfig?.scrollTries === 6 &&
      test.railConfig?.scrollStepPx === 200 && test.railConfig?.pollTimeoutMs === 3000 &&
      test.railConfig?.pollIntervalMs === 100,
    '轨道常量：刻度 10px、微调 6 次 / 200px、点击后 100ms 轮询最多 3s',
  )
  check(typeof test.clickTurnRail === 'function', 'client 暴露 clickTurnRail')
  check(
    typeof test.waitRailTurn === 'function' && typeof test.lastJumpFailure === 'function',
    'client 暴露 waitRailTurn / lastJumpFailure',
  )
  check(
    test.railLabelTurn?.({ getAttribute: (name) => (name === 'aria-label' ? '跳转到第 12 轮' : null) }) === 12,
    'railLabelTurn 解析中文「跳转到第 N 轮」',
  )
  check(
    test.railLabelTurn?.({ getAttribute: (name) => (name === 'aria-label' ? '加载并跳转到第 7 轮' : null) }) === 7,
    'railLabelTurn 解析中文「加载并跳转到第 N 轮」',
  )
  check(
    test.railLabelTurn?.({ getAttribute: (name) => (name === 'aria-label' ? 'Load and jump to turn 5' : null) }) === 5,
    'railLabelTurn 解析英文「… turn N」',
  )
  check(
    test.railLabelTurn?.({ getAttribute: () => null }) === 0,
    'railLabelTurn 无文案时返回 0',
  )

  /**
   * 带轮次轨道的假 DOM。
   * - 轨道是虚拟列表：只有落在 [scrollTop, scrollTop+clientHeight] 窗口里的刻度会挂载；
   * - indexShift 模拟 data-index 与 turn-1 不一致的版本差异；
   * - dataIndexOnlyFirst 让除第 1 个刻度外都没有 data-index，用来强制走 aria-label 匹配；
   * - loadOnClick 模拟「点刻度后 Chat 一次性加载该轮」；
   * - appearAfterScroll 模拟「只有把会话 scrollTop 归零触发分页后行才出现」。
   */
  function makeRailDom (options) {
    const settings = options ?? {}
    const targetTurn = settings.turn ?? 7
    const totalTurns = settings.totalTurns ?? 40
    const tickPx = settings.tickPx ?? 10
    const windowSize = settings.windowSize ?? 8
    const railHeight = windowSize * tickPx
    const indexShift = Number.isFinite(settings.indexShift) ? settings.indexShift : 0
    const clickedTurns = []
    let rowLoaded = settings.present === true

    const buttons = []
    for (let turn = 1; turn <= totalTurns; turn += 1) {
      const hasDataIndex = settings.dataIndexOnlyFirst === true ? turn === 1 : true
      buttons.push({
        hasDataIndex,
        parentElement: null,
        // 真实刻度有 offsetTop，用来反推刻度间距；noOffset 模拟拿不到几何的环境。
        offsetTop: settings.noOffset === true ? undefined : (turn - 1 + indexShift) * tickPx,
        closest: (selector) => (selector === '[data-conversation-session]' ? root : null),
        getAttribute (name) {
          if (name === 'data-index') return hasDataIndex ? String(turn - 1 + indexShift) : null
          if (name === 'aria-label') {
            const loaded = turn <= (settings.loadedThrough ?? 0)
            return (loaded ? '跳转到第 ' : '加载并跳转到第 ') + turn + ' 轮'
          }
          return null
        },
        click () {
          clickedTurns.push(turn)
          if (settings.loadOnClick === true && turn === targetTurn) rowLoaded = true
        },
      })
    }

    const rail = {
      style: { overflowY: 'auto' },
      scrollHeight: totalTurns * tickPx,
      clientHeight: railHeight,
      _scrollTop: 0,
      scrollWrites: [],
      get scrollTop () { return this._scrollTop },
      set scrollTop (value) {
        this._scrollTop = Number(value)
        this.scrollWrites.push(this._scrollTop)
      },
      querySelectorAll (selector) {
        if (selector !== 'button[data-index]' && selector !== 'button[aria-label]') return []
        const from = Math.max(0, Math.floor(this._scrollTop / tickPx))
        const to = Math.min(totalTurns - 1, Math.floor((this._scrollTop + railHeight) / tickPx))
        const out = []
        for (let index = from; index <= to; index += 1) {
          const button = buttons[index]
          if (button === undefined) continue
          if (selector === 'button[data-index]' && button.hasDataIndex !== true) continue
          out.push(button)
        }
        return out
      },
    }
    for (const button of buttons) button.parentElement = rail

    const root = {
      getAttribute: (name) => (name === 'data-conversation-session'
        ? (settings.sessionId ?? 'session-1')
        : null),
    }
    const row = makeRowNode()
    const conv = {
      scrollWrites: 0,
      _scrollTop: 200,
      get scrollTop () { return this._scrollTop },
      set scrollTop (value) {
        this._scrollTop = value
        this.scrollWrites += 1
        if (settings.appearAfterScroll === true) rowLoaded = true
      },
      getBoundingClientRect: () => ({ top: 0, bottom: 500, left: 0, right: 800 }),
      querySelectorAll (selector) {
        if (!rowLoaded) return []
        if (selector === '[data-chat-turn]') return [row]
        if (selector === '[data-chat-turn="' + targetTurn + '"]') return [row]
        return []
      },
      closest (selector) {
        return selector === '[data-conversation-session]' ? root : null
      },
    }
    const fakeDocument = {
      querySelector (selector) {
        if (selector === 'button[data-index]') {
          if (settings.rail === false) return null
          return rail.querySelectorAll('button[data-index]')[0] ?? null
        }
        if (selector === '[data-conversation-scroll]') return conv
        return null
      },
      querySelectorAll () { return [] },
    }
    return { document: fakeDocument, rail, conv, row, clickedTurns }
  }

  /** 取某轮（或不限轮次）的 jump done 日志参数。 */
  function jumpDoneLogs (turn) {
    return capturedLogs.filter((args) => (
      args[0] === '[dsh-search-jump] jump done' &&
      (turn === undefined || args[1]?.turn === turn)
    ))
  }

  // —— 1) __DSJ_DEBUG__ 关闭：成功跳转也不输出耗时日志 ——
  const quietDom = makeRailDom({ turn: 3, present: true, loadOnClick: true })
  sandbox.document = quietDom.document
  const quietOk = await jump(3, {
    sessionId: 'session-1', initialDelayMs: 0, railIntervalMs: 5, railSettleMs: 0, railRetryMs: 0,
  })
  check(quietOk === true, '调试关闭：轨道快路径仍能跳转成功')
  check(quietDom.conv.scrollWrites === 0, '快路径成功时没有把会话 scrollTop 归零（未触发历史分页）')
  check(jumpDoneLogs().length === 0, '__DSJ_DEBUG__ 关闭时不输出耗时日志')

  // —— 2) 打开调试日志 ——
  sandbox.window.__DSJ_DEBUG__ = true

  // 2a) data-index 路径：index = turn - 1
  const indexed = makeRailDom({ turn: 30, totalTurns: 60, present: true, loadOnClick: true })
  sandbox.document = indexed.document
  const indexedOk = await jump(30, {
    sessionId: 'session-1', initialDelayMs: 0, railIntervalMs: 5, railSettleMs: 0, railRetryMs: 0,
  })
  check(indexedOk === true, 'data-index 路径：跳到第 30 轮成功')
  check(indexed.clickedTurns.join(',') === '30', 'data-index 路径：点中第 30 轮刻度')
  check(indexed.rail.scrollWrites.length >= 1, 'data-index 路径：先估算位置滚动轨道')
  const indexedLog = jumpDoneLogs(30).at(-1)
  check(
    indexedLog?.[1]?.mode === 'rail' && indexedLog?.[1]?.turn === 30 && Number.isFinite(indexedLog?.[1]?.ms),
    '调试打开时输出 jump done { mode: rail, turn, ms }',
  )
  check(
    capturedLogs.some((args) => typeof args[1] === 'string' && args[1].startsWith('rail')),
    '调试打开时输出轨道诊断日志',
  )

  // 2b) index 有版本偏差（+1）时按 aria-label 反推 delta，仍点对轮次
  const shifted = makeRailDom({ turn: 30, totalTurns: 60, present: true, loadOnClick: true, indexShift: 1 })
  sandbox.document = shifted.document
  const shiftedOk = await jump(30, {
    sessionId: 'session-1', initialDelayMs: 0, railIntervalMs: 5, railSettleMs: 0, railRetryMs: 0,
  })
  check(
    shiftedOk === true && shifted.clickedTurns.join(',') === '30',
    'data-index 偏移 +1 时按 aria-label 校正后仍点对第 30 轮',
  )

  // 2c) 只有 aria-label 可匹配：两种中文文案各一例
  const loadedLabel = makeRailDom({
    turn: 30, totalTurns: 60, present: true, loadOnClick: true,
    dataIndexOnlyFirst: true, loadedThrough: 60,
  })
  sandbox.document = loadedLabel.document
  const loadedOk = await jump(30, {
    sessionId: 'session-1', initialDelayMs: 0, railIntervalMs: 5, railSettleMs: 0, railRetryMs: 0,
  })
  check(
    loadedOk === true && loadedLabel.clickedTurns.join(',') === '30',
    'aria-label 已加载文案「跳转到第 30 轮」能点中',
  )
  check(
    capturedLogs.some((args) => args[2]?.label === '跳转到第 30 轮'),
    '调试日志记录点中的 aria-label（已加载文案）',
  )

  const loadingLabel = makeRailDom({
    turn: 30, totalTurns: 60, present: true, loadOnClick: true,
    dataIndexOnlyFirst: true, loadedThrough: 3,
  })
  sandbox.document = loadingLabel.document
  const loadingOk = await jump(30, {
    sessionId: 'session-1', initialDelayMs: 0, railIntervalMs: 5, railSettleMs: 0, railRetryMs: 0,
  })
  check(
    loadingOk === true && loadingLabel.clickedTurns.join(',') === '30',
    'aria-label 未加载文案「加载并跳转到第 30 轮」能点中',
  )
  check(
    capturedLogs.some((args) => args[2]?.label === '加载并跳转到第 30 轮'),
    '调试日志记录点中的 aria-label（未加载文案）',
  )

  // 2d) 轨道未渲染 → clickTurnRail false，并落到慢路径成功
  const noRail = makeRailDom({ turn: 5, present: true, rail: false })
  sandbox.document = noRail.document
  check(await test.clickTurnRail(5, { railSettleMs: 0 }) === false, '轨道未渲染时 clickTurnRail 返回 false')
  const noRailOk = await jump(5, { sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, timeoutMs: 1000 })
  check(noRailOk === true, '轨道未渲染时回落到慢路径并跳转成功')
  check(noRail.conv.scrollWrites === 0, '目标行已存在时慢路径无需写 scrollTop')
  check(jumpDoneLogs(5).at(-1)?.[1]?.mode === 'scroll', '慢路径成功日志 mode=scroll')

  // 2e) 点了刻度但目标没出现 → 回退慢路径并最终成功
  const fallback = makeRailDom({ turn: 9, present: false, appearAfterScroll: true })
  sandbox.document = fallback.document
  const fallbackOk = await jump(9, {
    sessionId: 'session-1', initialDelayMs: 0, railTimeoutMs: 30, railIntervalMs: 5,
    railSettleMs: 0, railRetryMs: 0, intervalMs: 5, timeoutMs: 1000,
  })
  check(fallbackOk === true, '轨道点击后目标未出现 → 回退慢路径后成功')
  check(fallback.clickedTurns.join(',') === '9', '回退前确实点过第 9 轮刻度')
  check(fallback.conv.scrollWrites >= 1, '回退后慢路径把 scrollTop 归零触发分页')
  check(jumpDoneLogs(9).at(-1)?.[1]?.mode === 'scroll', '回退成功日志 mode=scroll')

  // 2f) 实测刻度间距：轨道间距 20px 时按实测值估算，一次滚动就点中
  const coarse = makeRailDom({ turn: 21, totalTurns: 80, present: true, loadOnClick: true, tickPx: 20 })
  sandbox.document = coarse.document
  check(
    await test.clickTurnRail(21, { railSettleMs: 0, railRetryMs: 0 }) === true,
    '实测刻度间距：间距 20px 时直接估算到位',
  )
  check(coarse.rail.scrollWrites.length === 1, '实测刻度间距：只滚动一次就点中')
  check(coarse.clickedTurns.join(',') === '21', '微调后点中的是第 21 轮')

  // 2g) 拿不到 offsetTop 时退回 10px 估算，靠方向推断 + ±200px 微调兜底
  const blindRail = makeRailDom({
    turn: 21, totalTurns: 80, present: true, loadOnClick: true, tickPx: 20, noOffset: true,
  })
  sandbox.document = blindRail.document
  check(
    await test.clickTurnRail(21, { railSettleMs: 0, railRetryMs: 0 }) === true,
    '拿不到刻度几何：靠方向推断 + ±200px 微调仍能找到',
  )
  check(blindRail.rail.scrollWrites.length >= 2, '微调时确实改了轨道的 scrollTop')
  check(blindRail.clickedTurns.join(',') === '21', '微调后点中的是第 21 轮')

  // 2h) 长会话：200 轮、轨道被压缩到 2px 一格，估算仍要落在目标附近
  const longRail = makeRailDom({
    turn: 180, totalTurns: 200, tickPx: 2, windowSize: 150, present: false, loadOnClick: true,
  })
  sandbox.document = longRail.document
  const longOk = await jump(180, {
    sessionId: 'session-1', initialDelayMs: 0, railIntervalMs: 5, railSettleMs: 0, railRetryMs: 0,
  })
  check(longOk === true, '长会话（200 轮 / 2px 一格）：轨道快路径仍能跳到第 180 轮')
  check(longRail.clickedTurns.join(',') === '180', '长会话：点中的是第 180 轮刻度')
  check(longRail.rail.scrollWrites.length <= 2, '长会话：按实测间距估算，不需要来回微调')

  // 2i) 旧会话的轨道还挂着时不点它（否则「打开了会话却没跳到对应轮」）
  const otherRail = makeRailDom({ turn: 7, totalTurns: 40, present: true, sessionId: 'session-other' })
  sandbox.document = otherRail.document
  check(
    await test.clickTurnRail(7, { sessionId: 'session-1', railSettleMs: 0, railRetryMs: 0 }) === false,
    '轨道属于其它会话：clickTurnRail 不点、返回 false',
  )
  check(otherRail.clickedTurns.length === 0, '轨道属于其它会话：一次点击都没发生')

  // 2j) 轨道点过、轮次其实到了，只是正文里认不到原词：停在那一轮，不回退慢路径
  const landed = makeRailDom({ turn: 9, present: false, loadOnClick: true })
  sandbox.document = landed.document
  const landedOk = await jump(9, {
    sessionId: 'session-1', initialDelayMs: 0, hit: { query: '这一轮里没有的词' },
    railTimeoutMs: 30, railIntervalMs: 5, railSettleMs: 0, railRetryMs: 0,
  })
    check(landedOk === false, '认不到原词：如实报告失败（面板给重试）')
    check(landed.clickedTurns.join(',') === '9', '认不到原词：仍然点了第 9 轮刻度')
    check(landed.conv.scrollWrites === 0, '认不到原词：没有退回慢路径把 scrollTop 拽回顶部')
    check(test.lastJumpFailure().includes('已到第 9 轮'), '认不到原词：失败原因说明「已到该轮」')
    check(test.lastJumpPartial?.() === true, '认不到原词：标记为「到了但没对上一句」（提示文案据此区分）')
    check(landed.row.classList.added.includes('dsj-jump-flash'), '认不到原词：仍然定位并高亮那一轮')

  /* --------------------- 打开会话后等会话真的切过来（长会话） */
  section('Client 跳转 · 等目标会话挂载')

  check(typeof test.waitForTargetSession === 'function', 'client 暴露 waitForTargetSession')

  {
    let polls = 0
    const switching = {
      closest: () => ({ getAttribute: () => (polls++ >= 2 ? 'session-1' : 'session-old') }),
    }
    sandbox.document = { querySelector: (s) => (s === '[data-conversation-scroll]' ? switching : null) }
    check(await test.waitForTargetSession('session-1', 0, 500) === true, '会话切换完成后才返回（不抢跑）')

    sandbox.document = {
      querySelector: (s) => (s === '[data-conversation-scroll]'
        ? { closest: () => ({ getAttribute: () => 'session-old' }) }
        : null),
    }
    check(
      await test.waitForTargetSession('session-1', 0, 130) === false,
      '会话始终没切过来：超时返回 false（调用方继续尝试）',
    )

    sandbox.document = { querySelector: () => null }
    check(await test.waitForTargetSession('', 0, 500) === true, '不知道目标会话时按旧行为直接开始')
  }

  // —— 3) 失败原因写进 jumpStore 的 message（面板提示用） ——
  section('Client 跳转失败原因（面板提示）')
  const railStore = test.jumpStore

  const railGone = makeRailDom({ turn: 9, present: false, rail: false })
  sandbox.document = railGone.document
  const railGoneController = test.createJumpController({
    jump,
    openSession: () => true,
    closePanel: () => {},
    store: railStore,
    getFailure: () => test.lastJumpFailure?.(),
  })
  railStore.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
  await railGoneController.run(
    { sessionId: 'session-1', turn: 9 },
    { initialDelayMs: 0, intervalMs: 5, maxTries: 1, timeoutMs: 30 },
  )
  check(railStore.get().status === 'failed', '轨道缺失且翻不到 → failed')
  check(railStore.get().message.includes('未找到轮次轨道'), '失败消息指出「未找到轮次轨道」')
  check(railStore.get().message.includes('翻到底仍未找到第 9 轮'), '失败消息指出「翻到底仍未找到第 9 轮」')

  const railStuck = makeRailDom({ turn: 9, present: false })
  sandbox.document = railStuck.document
  const railStuckController = test.createJumpController({
    jump,
    openSession: () => true,
    closePanel: () => {},
    store: railStore,
    getFailure: () => test.lastJumpFailure?.(),
  })
  railStore.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
  await railStuckController.run(
    { sessionId: 'session-1', turn: 9 },
    { initialDelayMs: 0, railIntervalMs: 5, railSettleMs: 0, railRetryMs: 0, intervalMs: 5, maxTries: 1, timeoutMs: 30 },
  )
  check(railStore.get().status === 'failed', '轨道点了但目标始终不出现 → failed')
  check(
    railStore.get().message.includes('轨道点击后 3s 内目标轮未出现'),
    '失败消息指出「轨道点击后 3s 内目标轮未出现」（默认 3s 超时）',
  )
  check(railStore.get().message.includes('翻到底仍未找到第 9 轮'), '失败消息同时给出慢路径结果')
  check(
    capturedWarns.some((args) => String(args[0]).includes('没有加载出来')),
    '失败时仍输出 console.warn（不依赖 __DSJ_DEBUG__）',
  )
  railStore.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
  sandbox.window.__DSJ_DEBUG__ = false

  section('Client 跳转失败提示与重试')
  const store = test.jumpStore
  check(store !== null && typeof store?.set === 'function', 'client 暴露 jumpStore')

  let jumpCalls = 0
  const retryOpened = []
  const jumpHits = []
  const controller = test.createJumpController?.({
    jump: async (turn, options) => {
      jumpHits.push(options.hit)
      jumpCalls += 1
      return jumpCalls > 1
    },
    openSession: (id) => { retryOpened.push(id); return true },
    closePanel: () => {},
    store,
  })
  check(typeof controller?.run === 'function' && typeof controller?.retry === 'function', 'createJumpController 暴露 run/retry')
  if (controller !== null && controller !== undefined) {
    store.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
    const originalHit = { sessionId: 's-1', turn: 3, query: '关键词' }
    const firstRun = await controller.run(originalHit)
    check(firstRun === false && store.get().status === 'failed', '跳转失败进入 failed')
    check(store.get().message.includes('未找到轮次轨道'), '失败消息说明卡在没找到轮次轨道')
    check(controller.retry() === true, 'retry() 返回 true')
    await delay(20)
    check(retryOpened[0] === 's-1' && jumpCalls === 2, 'retry 重新打开会话并再跳一次')
    check(jumpHits.length === 2 && jumpHits.every(hit => hit === originalHit), '首次跳转和重试均保留原始命中与关键词')
    check(store.get().status === 'idle' && store.get().retries === 1, '重试成功回到 idle 并记录次数')
  }

  if (typeof test.JumpNotice === 'function') {
    store.set({ status: 'failed', sessionId: 's-1', turn: 3, message: '目标轮次未在 15 秒内加载出来', retries: 0 })
    const failedElement = test.JumpNotice({ onRetry: () => {}, onDismiss: () => {} })
    check(failedElement?.type === 'element' && failedElement.args?.[0] === 'div', '失败时 JumpNotice 渲染提示')
    const children = Array.isArray(failedElement.args) ? failedElement.args.slice(2) : []
    const labels = children
      .filter((child) => child?.type === 'element' && child.args?.[0] === 'button')
      .map((child) => child.args[2] ?? '')
    check(labels.includes('重试') && labels.includes('关闭'), '失败提示含重试/关闭')
    const failedText = children
      .filter((child) => child?.type === 'element' && typeof child.args?.[1]?.className === 'string')
      .map((child) => String(child.args?.[2] ?? ''))
      .join(' ')
    check(failedText.startsWith('没跳到第 3 轮'), '失败提示明确写「没跳到第 N 轮」')
    check(
      failedElement.args?.[1]?.['data-kind'] === 'failed',
      '失败提示标记为 failed（红框）',
    )

    // 到了那一轮但没对上一句：文案换成「已到…但没停到那一句」，颜色换成 partial。
    store.set({
      status: 'failed', sessionId: 's-1', turn: 3, retries: 0, partial: true,
      message: '已到第 3 轮，但可见正文中未找到原词。',
    })
    const partialElement = test.JumpNotice({ onRetry: () => {}, onDismiss: () => {} })
    const partialText = (Array.isArray(partialElement?.args) ? partialElement.args.slice(2) : [])
      .filter((child) => child?.type === 'element' && typeof child.args?.[1]?.className === 'string')
      .map((child) => String(child.args?.[2] ?? ''))
      .join(' ')
    check(partialText.startsWith('已到第 3 轮，但没停到那一句'), '未对上一句时提示「已到…但没停到那一句」')
    check(partialElement?.args?.[1]?.['data-kind'] === 'partial', '未对上一句时标记为 partial（黄框）')

    store.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
    check(test.JumpNotice({ onRetry: () => {}, onDismiss: () => {} }) === null, '非失败状态不渲染提示')
  }

  if (typeof jump === 'function' && controller !== null && controller !== undefined) {
    sandbox.document = makeFakeDom({ turn: 9, present: false }).document
    const realJumpController = test.createJumpController({
      jump,
      openSession: () => true,
      closePanel: () => {},
      store,
      getFailure: () => test.lastJumpFailure?.(),
    })
    store.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
    await realJumpController.run(
      { sessionId: 'session-1', turn: 9 },
      { initialDelayMs: 0, intervalMs: 5, maxTries: 1, timeoutMs: 30 },
    )
    check(store.get().status === 'failed', '真实分页超时进入 failed')
    check(store.get().message.includes('未找到轮次轨道'), '真实失败消息指出未找到轮次轨道')
    check(store.get().message.includes('翻到底仍未找到第 9 轮'), '真实失败消息给出翻到底仍未找到的轮次')
  }
}

async function main () {
  section('Package')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  check(pkg.name === 'dsh-search-jump', 'package name = dsh-search-jump')
  check(pkg.version === '0.7.7', 'package version = 0.7.7')
  check(pkg.type === 'module', 'package type = module')
  check(pkg.license === 'MIT', 'package license = MIT')
  check(pkg.main === './lib/index.js', 'package main 指向 lib/index.js')
  check(pkg.exports?.['.']?.default === './lib/index.js', 'exports[.] 指向 host 入口')
  check(pkg.exports?.['./client']?.default === './client.js', 'exports[./client] 指向 client.js')
  check(pkg.engines?.dsh === '>=0.2.2-rc.1 <0.4.0-0', 'engines.dsh 正确')
  check(pkg.engines?.node === '>=22', 'engines.node 正确')
  check(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch 正确')
  check(pkg.dsh?.client?.platform === 'web', 'dsh.client.platform = web')
  check(
    Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-workspace'),
    'dsh.client.inject 含 ui-workspace',
  )

  const required = ['lib/index.js', 'client.js', 'cordis.patch.yml', 'README.md', 'locale/zh.json', 'locale/en.json']
  for (const relative of required) {
    check(existsSync(join(root, relative)), `文件存在：${relative}`)
  }
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
  check(patch.includes('id: search-jump') && patch.includes('name: dsh-search-jump'), 'cordis.patch.yml 含插入行')

  section('语法')
  syntaxCheckHost()
  syntaxCheckClient()

  await runHostChecks()
  await runClientChecks()

  console.log(`\n${failures.length === 0 ? '全部通过' : '存在失败'}：${passed} 项通过，${failures.length} 项失败`)
  if (failures.length > 0) {
    for (const failure of failures) console.error(` - ${failure}`)
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
