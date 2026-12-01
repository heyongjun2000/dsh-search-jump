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
    starts: {},
    titles: {},
    updatedAt: {},
    liveSessions: new Set(),
    calls: { sessions: [], events: [], titles: [], lists: 0 },
    failSearchSessions: false,
    failEventSessions: new Set(),
    ignoreEventLimit: false,
  }

  const routes = []
  const effects = []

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
      if (name === 'sessions') {
        return {
          get (id) {
            return state.liveSessions.has(id) ? { id } : undefined
          },
        }
      }
      if (name === 'sessionProjections') {
        return {
          snapshot (session) {
            return {
              values: {
                sessionListMetadata: { lastPromptAt: state.updatedAt[session.id] ?? 0 },
              },
            }
          },
        }
      }
      if (name === 'sessionProjectionCache') {
        return {
          cachedSnapshot (header) {
            return {
              values: {
                sessionListMetadata: { lastPromptAt: state.updatedAt[header.id] ?? 0 },
              },
            }
          },
        }
      }
      return undefined
    },
    sessionQuery: {
      async searchSessions (request) {
        state.calls.sessions.push(clone(request))
        if (state.failSearchSessions) throw new Error('模拟后端故障')
        return { items: state.candidates.slice(0, request.limit ?? 20), nextCursor: undefined }
      },
      async searchEvents (request) {
        state.calls.events.push(clone(request))
        if (state.failEventSessions.has(request.sessionId)) {
          throw new Error('模拟会话内搜索故障')
        }
        const all = state.events[request.sessionId] ?? []
        const items = state.ignoreEventLimit ? all : all.slice(0, request.limit ?? 20)
        const candidate = state.candidates.find((item) => item.header.id === request.sessionId)
        const record = state.records.find((item) => item.header.id === request.sessionId)
        return {
          session: {
            id: request.sessionId,
            cwd: candidate?.header?.cwd ?? record?.header?.cwd ?? '',
          },
          items,
          nextCursor: undefined,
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
      async listEvents (sessionId) {
        return (state.starts[sessionId] ?? []).map((seq) => ({ seq, type: 'turn/start' }))
      },
      async listSessions () {
        state.calls.lists += 1
        return state.records
      },
    },
  }

  function resetCalls () {
    state.calls = { sessions: [], events: [], titles: [], lists: 0 }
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

  const multi = await call('/search-jump/api/search?q=alpha&limit=5&perSession=3&sort=relevance')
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

  const capped = await call('/search-jump/api/search?q=alpha&limit=3&perSession=2&sort=relevance')
  check(capped.json?.total === 3, 'limit=3 时结果条目数被截到 3')
  check(capped.json?.groups?.length === 2, '截断后仍保留会话分组')

  resetCalls()
  const perSessionHigh = await call('/search-jump/api/search?q=alpha&limit=1&perSession=99&sort=relevance')
  check(perSessionHigh.json?.perSession === 10, 'perSession=99 夹到 10')
  check(state.calls.events[0]?.limit === 10, 'searchEvents 收到 limit=10')
  check(perSessionHigh.json?.total === 1, 'limit=1 只返回 1 条')

  resetCalls()
  const perSessionLow = await call('/search-jump/api/search?q=alpha&limit=1&perSession=0&sort=relevance')
  check(perSessionLow.json?.perSession === 1, 'perSession=0 夹到 1')
  check(state.calls.events[0]?.limit === 1, 'searchEvents 收到 limit=1')

  resetCalls()
  const perSessionDefault = await call('/search-jump/api/search?q=alpha&limit=1&sort=relevance')
  check(perSessionDefault.json?.perSession === 5, 'perSession 默认 = 5')
  check(state.calls.events[0]?.limit === 5, 'searchEvents 默认 limit=5')

  resetCalls()
  const perSessionBad = await call('/search-jump/api/search?q=alpha&limit=2&perSession=abc&sort=relevance')
  check(perSessionBad.json?.perSession === 5, 'perSession 非法值回退 5')

  resetCalls()
  state.ignoreEventLimit = true
  const forcedCap = await call('/search-jump/api/search?q=alpha&limit=10&perSession=2&sort=relevance')
  check(
    Array.isArray(forcedCap.json?.groups) &&
      forcedCap.json.groups.every((group) => group.hits.length <= 2),
    '后端返回超额命中时仍按 perSession 截断',
  )
  state.ignoreEventLimit = false

  resetCalls()
  const dialogScope = await call('/search-jump/api/search?q=alpha&limit=3&scope=dialog&sort=relevance')
  const dialogTypes = typeFilterOf(state.calls.sessions.at(-1))
  check(
    dialogTypes.includes('user/message') && dialogTypes.includes('assistant/message') &&
      !dialogTypes.includes('tool/call'),
    'scope=dialog 只查 user/assistant',
  )
  check(dialogScope.json?.scope === 'dialog', '响应回显 scope=dialog')

  resetCalls()
  const allScope = await call('/search-jump/api/search?q=alpha&limit=3&scope=all&sort=relevance')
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
  const badScope = await call('/search-jump/api/search?q=alpha&limit=3&scope=bogus&sort=relevance')
  check(badScope.json?.scope === 'dialog', '非法 scope 回退 dialog')
  check(!typeFilterOf(state.calls.sessions.at(-1)).includes('tool/call'), '非法 scope 使用 dialog 过滤器')

  resetCalls()
  const titleScope = await call('/search-jump/api/search?q=BETA&limit=5&scope=title&sort=relevance')
  check(state.calls.sessions.length === 0, '相关度标题模式不调用 searchSessions')
  check(state.calls.lists === 1, '相关度标题模式调用 listSessions')
  const titleHit = titleScope.json?.hits?.[0] ?? {}
  check(titleHit.sessionId === 's-b' && titleHit.title === 'Beta session', '标题包含匹配且大小写不敏感')
  check(titleHit.role === 'title' && titleHit.turn === 0, '标题命中 role=title、turn=0')
  check(titleHit.eventSeq === 26 && titleHit.snippet === 'Beta session', '标题命中带 eventSeq 与 snippet')

  resetCalls()
  const titleMiss = await call('/search-jump/api/search?q=zzz&limit=5&scope=title&sort=relevance')
  check(titleMiss.json?.ok === true && titleMiss.json?.hits?.length === 0, '标题无匹配返回空')

  state.failSearchSessions = true
  const failed = await call('/search-jump/api/search?q=boom&sort=relevance')
  check(failed.res.state.status === 200 && failed.json?.ok === false, 'searchSessions 故障返回 ok:false')
  check(failed.json?.error?.message === '模拟后端故障', '错误消息透传')
  state.failSearchSessions = false

  state.failEventSessions.add('s-a')
  const isolated = await call('/search-jump/api/search?q=alpha&limit=5&perSession=3&sort=relevance')
  check(isolated.json?.ok === true, '单会话 searchEvents 失败时整体仍 ok')
  check(
    Array.isArray(isolated.json?.groups) &&
      isolated.json.groups.every((group) => group.sessionId !== 's-a') &&
      isolated.json.groups.some((group) => group.sessionId === 's-b'),
    '失败会话被跳过，其余结果保留',
  )
  state.failEventSessions.clear()

  // ================================================================ 时间序
  section('Host · sort=time 分页')
  setTimeScenario()

  const first = await call('/search-jump/api/search?q=alpha&pageSize=2&scanLimit=10')
  check(first.json?.ok === true && first.json?.sort === 'time', '默认 sort=time')
  check(state.calls.sessions.length === 0, '时间序不调用 searchSessions')
  check(first.json?.groups?.length === 2, 'pageSize=2 返回 2 个会话组')
  check(
    first.json.groups.map((group) => group.sessionId).join(',') === 't-b,t-c',
    '组间按 updatedAt 倒序（t-b 900 > t-c 800）',
  )
  check(first.json.groups[0]?.updatedAt === 900, '组带会话 updatedAt')
  check(
    first.json.groups[0].hits.map((hit) => hit.time).join(',') === '10,20,30',
    '组内按事件时间升序',
  )
  check(first.json?.total === 5, 'pageSize 是分组数，不是命中条数')
  check(first.json?.hasMore === true && typeof first.json?.nextCursor === 'string', '第一页有 nextCursor')
  check(first.json?.scanned === 2, 'scanned 记录本次扫描会话数')

  const firstCursor = encodeURIComponent(first.json.nextCursor)
  const second = await call('/search-jump/api/search?q=alpha&pageSize=2&scanLimit=10&cursor=' + firstCursor)
  check(second.json?.ok === true, '第二页 ok')
  check(
    second.json.groups.map((group) => group.sessionId).join(',') === 't-a,t-e',
    '第二页从 cursor 继续（跳过空命中 t-d）',
  )
  check(second.json?.hasMore === false && second.json?.nextCursor === null, '最后一页 hasMore=false')
  check(
    second.json.groups.find((group) => group.sessionId === 't-a')?.hits.length === 5,
    '时间序 perSession 默认 = 5',
  )
  check(
    first.json.groups.concat(second.json.groups)
      .map((group) => group.sessionId)
      .filter((id, index, list) => list.indexOf(id) === index).length === 4,
    '两页会话分组无重复',
  )

  // 会话删除：lastId 不存在时按 lastUpdatedAt 继续。
  setTimeScenario()
  const delFirst = await call('/search-jump/api/search?q=alpha&pageSize=2&scanLimit=10')
  const delCursor = encodeURIComponent(delFirst.json.nextCursor)
  state.records = state.records.filter((record) => record.header.id !== 't-c')
  const delNext = await call('/search-jump/api/search?q=alpha&pageSize=2&scanLimit=10&cursor=' + delCursor)
  check(delNext.json?.ok === true, '会话删除后 cursor 仍可用')
  check(
    delNext.json.groups.every((group) => group.sessionId !== 't-c') &&
      delNext.json.groups.map((group) => group.sessionId).join(',') === 't-a,t-e',
    'lastId 删除后按 updatedAt 继续，不重复也不报错',
  )

  // 新会话插入到 cursor 之前：快照式分页本次跳过它，不重复已加载组。
  setTimeScenario()
  const insFirst = await call('/search-jump/api/search?q=alpha&pageSize=2&scanLimit=10')
  const insCursor = encodeURIComponent(insFirst.json.nextCursor)
  state.records.push(makeRecord('t-new', 'C:/new', 60))
  state.updatedAt['t-new'] = 1000
  const insNext = await call('/search-jump/api/search?q=alpha&pageSize=2&scanLimit=10&cursor=' + insCursor)
  check(
    insNext.json?.groups?.every((group) => group.sessionId !== 't-new') &&
      insNext.json?.groups?.map((group) => group.sessionId).join(',') === 't-a,t-e',
    '新会话插到 cursor 之前时本次分页跳过，不重复组头',
  )

  // cursor 签名不匹配 / 格式错误：重置到第一页并标记 cursorReset。
  setTimeScenario()
  const sigFirst = await call('/search-jump/api/search?q=alpha&pageSize=2&scanLimit=10')
  const sigCursor = encodeURIComponent(sigFirst.json.nextCursor)
  const sigReset = await call('/search-jump/api/search?q=other&pageSize=2&scanLimit=10&cursor=' + sigCursor)
  check(sigReset.json?.cursorReset === true, '查询变更导致 cursor 重置')
  check(sigReset.json?.groups?.[0]?.sessionId === 't-b', '重置后从第一页开始')

  const badCursor = await call('/search-jump/api/search?q=alpha&pageSize=2&cursor=not-a-cursor')
  check(badCursor.json?.cursorReset === true && badCursor.json?.ok === true, '非法 cursor 安全重置')

  // 空页推进：scanLimit=1 时第一页无命中也要给新 cursor。
  setTimeScenario()
  state.events['t-b'] = []
  state.events['t-c'] = []
  const empty1 = await call('/search-jump/api/search?q=alpha&pageSize=1&scanLimit=1')
  check(empty1.json?.groups?.length === 0 && empty1.json?.scanned === 1, '空页只扫描 scanLimit 个会话')
  check(empty1.json?.hasMore === true && typeof empty1.json?.nextCursor === 'string', '空页返回新 cursor')
  const empty2 = await call('/search-jump/api/search?q=alpha&pageSize=1&scanLimit=1&cursor=' + encodeURIComponent(empty1.json.nextCursor))
  check(empty2.json?.groups?.length === 0 && empty2.json?.hasMore === true, '连续空页 cursor 继续推进')
  const empty3 = await call('/search-jump/api/search?q=alpha&pageSize=1&scanLimit=1&cursor=' + encodeURIComponent(empty2.json.nextCursor))
  check(empty3.json?.groups?.length === 0 && empty3.json?.hasMore === true, '第三个空页仍然只推进 cursor')
  const empty4 = await call('/search-jump/api/search?q=alpha&pageSize=1&scanLimit=1&cursor=' + encodeURIComponent(empty3.json.nextCursor))
  check(empty4.json?.groups?.[0]?.sessionId === 't-a', '第四个空页后命中 t-a')

  // 标题时间序：不查 FTS，按 updatedAt 扫描。
  setTimeScenario()
  resetCalls()
  const timeTitle = await call('/search-jump/api/search?q=time&scope=title&pageSize=2&scanLimit=10')
  check(state.calls.sessions.length === 0 && state.calls.events.length === 0, '时间序标题模式不查 FTS')
  check(
    timeTitle.json?.groups?.map((group) => group.sessionId).join(',') === 't-b,t-c',
    '标题时间序按 updatedAt 倒序',
  )
  check(timeTitle.json?.hits?.every((hit) => hit.role === 'title' && hit.turn === 0), '标题命中结构正确')

  // 默认值和参数夹取。
  const clamp = await call('/search-jump/api/search?q=alpha&pageSize=99&scanLimit=999&perSession=99')
  check(clamp.json?.pageSize === 20, 'pageSize 夹到 20')
  check(clamp.json?.scanLimit === 200, 'scanLimit 夹到 200')
  check(clamp.json?.perSession === 10, 'perSession 夹到 10')
  const clampLow = await call('/search-jump/api/search?q=alpha&pageSize=0&scanLimit=0&perSession=0')
  check(clampLow.json?.pageSize === 1 && clampLow.json?.scanLimit === 1 && clampLow.json?.perSession === 1, '下限夹取到 1')
  const badSort = await call('/search-jump/api/search?q=alpha&sort=bogus&pageSize=1')
  check(badSort.json?.sort === 'time', '非法 sort 回退 time')

  const emptyQuery = await call('/search-jump/api/search?q=%20%20&scope=all&perSession=99&cursor=bad')
  check(emptyQuery.json?.ok === true && emptyQuery.json?.hits?.length === 0, '空查询返回空结果')
  check(emptyQuery.json?.scope === 'all' && emptyQuery.json?.perSession === 10, '空查询回显夹取参数')
  check(emptyQuery.json?.cursorReset === true, '空查询也标记非法 cursor')

  // ================================================================ health / 防护
  section('Host · health / 跨站防护')
  const health = await call('/search-jump/api/health')
  check(health.json?.ok === true && health.json?.service === 'dsh-search-jump', 'health 可用')
  check(health.json?.version === '0.3.0', 'health 版本 = 0.3.0')
  check(health.json?.defaultSort === 'time', 'health defaultSort=time')
  check(health.json?.defaultPageSize === 8 && health.json?.defaultPerSession === 5, 'health 默认分页参数')
  check(health.json?.defaultScanLimit === 40, 'health defaultScanLimit=40')
  check(
    Array.isArray(health.json?.scopes) && ['dialog', 'title', 'all'].every((scope) => health.json.scopes.includes(scope)),
    'health 列出三种 scope',
  )

  const post = await call('/search-jump/api/search?q=x', 'POST')
  check(post.res.state.status === 405, 'POST 返回 405')
  const missing = await call('/search-jump/api/nope')
  check(missing.res.state.status === 404, '未知路径返回 404')

  const crossSite = await call('/search-jump/api/search?q=x', 'GET', { 'sec-fetch-site': 'cross-site' })
  check(crossSite.res.state.status === 403, 'Sec-Fetch-Site: cross-site 返回 403')
  const badOrigin = await call('/search-jump/api/search?q=x', 'GET', {
    origin: 'https://evil.example',
    host: '127.0.0.1:7335',
  })
  check(badOrigin.res.state.status === 403, 'Origin/Host 不一致返回 403')
  const goodOrigin = await call('/search-jump/api/search?q=x', 'GET', {
    origin: 'http://127.0.0.1:7335',
    host: '127.0.0.1:7335',
    'sec-fetch-site': 'same-origin',
  })
  check(goodOrigin.res.state.status === 200, '同源请求放行')
  const noHeaders = await call('/search-jump/api/search?q=x')
  check(noHeaders.res.state.status === 200, '无 Origin/Host（桌面 IPC 桥）放行')
  const fileOrigin = await call('/search-jump/api/search?q=x', 'GET', {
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
    console,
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
  check(merged[0]?.hits?.map((hit) => hit.eventSeq).join(',') === '2,3', '合并后组内按时间升序')
  check(merged?.map((group) => group.sessionId).join(',') === 'a,b,c', '合并后保持原有组顺序并追加新组')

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
    check(findElements(idleTree, 'dsj-sentinel').length === 1, 'SearchPage 渲染底部 sentinel')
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
  function makeFakeDom (options) {
    const settings = options ?? {}
    const targetTurn = settings.turn ?? 3
    const present = settings.present !== false
    const sessionId = settings.sessionId ?? 'session-1'
    const root = { getAttribute: (name) => (name === 'data-conversation-session' ? sessionId : null) }
    const rowNode = {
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
  check(test.jumpIntervalFor?.(0) === 300 && test.jumpIntervalFor?.(4) === 300, '前 5 次间隔 300ms')
  check(test.jumpIntervalFor?.(5) === 500, '第 6 次起间隔 500ms')

  if (typeof jump === 'function') {
    const domHit = makeFakeDom({ sessionId: 'session-1', turn: 3, present: true })
    sandbox.document = domHit.document
    const hitOk = await jump(3, { sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, timeoutMs: 1500 })
    check(hitOk === true, '目标轮次已加载：返回 true')
    check(domHit.rowNode.scrollOptions?.block === 'center', '命中后 scrollIntoView({block:center})')
    check(domHit.rowNode.classList.added.includes('dsj-jump-flash'), '命中后加高亮')
    check(domHit.scroller.scrollWrites === 0, '目标已出现：停止轮询')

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

  section('Client 跳转失败提示与重试')
  const store = test.jumpStore
  check(store !== null && typeof store?.set === 'function', 'client 暴露 jumpStore')

  let jumpCalls = 0
  const retryOpened = []
  const controller = test.createJumpController?.({
    jump: async () => { jumpCalls += 1; return jumpCalls > 1 },
    openSession: (id) => { retryOpened.push(id); return true },
    closePanel: () => {},
    store,
  })
  check(typeof controller?.run === 'function' && typeof controller?.retry === 'function', 'createJumpController 暴露 run/retry')
  if (controller !== null && controller !== undefined) {
    store.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
    const firstRun = await controller.run({ sessionId: 's-1', turn: 3 })
    check(firstRun === false && store.get().status === 'failed', '跳转失败进入 failed')
    check(store.get().message.includes('15'), '失败消息说明 15 秒超时')
    check(controller.retry() === true, 'retry() 返回 true')
    await delay(20)
    check(retryOpened[0] === 's-1' && jumpCalls === 2, 'retry 重新打开会话并再跳一次')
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
    })
    store.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
    await realJumpController.run(
      { sessionId: 'session-1', turn: 9 },
      { initialDelayMs: 0, intervalMs: 5, maxTries: 1, timeoutMs: 30 },
    )
    check(store.get().status === 'failed', '真实分页超时进入 failed')
    check(store.get().message.includes('15'), '真实超时消息可展示')
  }
}

async function main () {
  section('Package')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  check(pkg.name === 'dsh-search-jump', 'package name = dsh-search-jump')
  check(pkg.version === '0.3.0', 'package version = 0.3.0')
  check(pkg.type === 'module', 'package type = module')
  check(pkg.license === 'MIT', 'package license = MIT')
  check(pkg.main === './lib/index.js', 'package main 指向 lib/index.js')
  check(pkg.exports?.['.']?.default === './lib/index.js', 'exports[.] 指向 host 入口')
  check(pkg.exports?.['./client']?.default === './client.js', 'exports[./client] 指向 client.js')
  check(pkg.engines?.dsh === '>=0.2.2-rc.1 <0.3.0-0', 'engines.dsh 正确')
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
