#!/usr/bin/env node
/**
 * dsh-search-jump 自检（纯本地、无网络、无真实 DSH）：
 * 1. package.json 必填字段与文件存在性；
 * 2. host / client 两个入口的语法校验；
 * 3. Host 路由：多命中分组/排序、scope 三档、perSession 夹取、失败隔离；
 * 4. Client：slot 注册、分组兜底、跳转算法、失败提示与重试控制器。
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

/**
 * 语法校验的进程内等价物。
 *
 * 本环境禁止 Node 子进程用管道捕获 stdio（spawnSync 会 EPERM），所以不调
 * `node --check`：host 用动态 import 证明 ESM 可解析，client 用 vm.Script
 * 只解析不执行。
 */
function syntaxCheckHost () {
  // 由 runHostChecks 的 await import() 证明；这里只标注检查点。
  check(true, 'lib/index.js ESM 解析通过（动态 import 等价于 --check）')
}

function syntaxCheckClient () {
  const file = join(root, 'client.js')
  try {
    new vm.Script(readFileSync(file, 'utf8'), { filename: 'client.js' })
    check(true, 'client.js 语法解析通过（vm.Script 等价于 --check）')
  } catch (error) {
    check(false, 'client.js 语法解析通过（vm.Script 等价于 --check）', String(error))
  }
}

/** 收集 JSON 响应。 */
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

function clone (value) {
  return JSON.parse(JSON.stringify(value))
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
    bestMatch: {
      sessionId: id,
      seq: 0,
      type: 'user/message',
      time: 0,
      surface: 'current',
      snippet: '',
    },
  }
}

function makeRecord (id, cwd, createdAt) {
  return {
    header: { id, cwd, createdAt },
    live: false,
    persisted: true,
  }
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
    events: {},
    starts: {},
    titles: {},
    records: [],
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
        return {
          session: { id: request.sessionId, cwd: candidate?.header?.cwd ?? '' },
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
    state.starts = {
      's-a': [0, 10, 20],
      's-b': [0, 10, 20],
      's-c': [0],
    }
    state.titles = {
      's-a': { title: 'Alpha session', eventSeq: 6, updatedAt: 1760000000100 },
      's-b': { title: 'Beta session', eventSeq: 26, updatedAt: 1760000000200 },
      's-c': { title: 'Gamma session', eventSeq: 3, updatedAt: 1760000000300 },
    }
    state.records = [
      makeRecord('s-b', 'C:/b', 1760000000200),
      makeRecord('s-a', 'C:/a', 1760000000100),
      makeRecord('s-c', 'C:/c', 1760000000300),
    ]
    state.failSearchSessions = false
    state.failEventSessions.clear()
    resetCalls()
  }

  function resetCalls () {
    state.calls = { sessions: [], events: [], titles: [], lists: 0 }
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

  setDialogScenario()

  // ---- A1：多命中、分组、组内 turn 升序、limit 条目数 ----
  const multi = await call('/search-jump/api/search?q=alpha&limit=5&perSession=3')
  check(multi.res.state.status === 200, '多命中搜索返回 200')
  check(multi.json?.ok === true, '多命中搜索返回 ok:true')
  check(multi.json?.total === 5 && multi.json?.hits?.length === 5, 'limit=5 返回 5 条命中')
  check(multi.json?.scope === 'dialog', '默认 scope = dialog')
  check(multi.json?.perSession === 3, '默认/传入 perSession = 3')
  check(multi.json?.groups?.length === 2, '命中按会话分成 2 组')
  check(multi.json.groups[0]?.sessionId === 's-b', '整体顺序沿用 searchSessions 候选顺序（s-b 在前）')
  check(multi.json.groups[1]?.sessionId === 's-a', '第二组为 s-a')
  check(multi.json.groups[0]?.hits?.length === 2, 's-b 保留 2 条命中')
  check(multi.json.groups[1]?.hits?.length === 3, 's-a 保留 3 条命中')
  check(
    multi.json.groups[1].hits.map((hit) => hit.turn).join(',') === '1,2,3',
    '组内按 turn 升序（s-a: 1,2,3）',
    JSON.stringify(multi.json.groups[1].hits.map((hit) => hit.turn)),
  )
  check(
    multi.json.groups[0].hits.map((hit) => hit.turn).join(',') === '1,3',
    '组内按 turn 升序（s-b: 1,3）',
  )
  const flatSessionOrder = multi.json.hits.map((hit) => hit.sessionId)
  check(
    flatSessionOrder.join(',') === 's-b,s-b,s-a,s-a,s-a',
    '扁平 hits 仍按会话分组连续排列',
    flatSessionOrder.join(','),
  )
  check(multi.json.hits.every((hit) => (
    typeof hit.sessionId === 'string' &&
    typeof hit.title === 'string' &&
    Number.isFinite(hit.eventSeq) &&
    Number.isFinite(hit.turn) &&
    typeof hit.role === 'string' &&
    typeof hit.snippet === 'string'
  )), '每条命中都带 sessionId/title/eventSeq/turn/role/snippet')
  check(multi.json.hits.some((hit) => hit.snippet === 'Beta second'), 'snippet 空白已归一化')
  check(multi.json.hits.every((hit) => !hit.snippet.includes('\n')), '所有 snippet 都不含换行')
  check(multi.json.hits[0]?.title === 'Beta session', '命中标题来自 readTitleSnapshots')
  check(state.calls.events.every((request) => request.limit === 3), 'searchEvents 收到 perSession=3')

  const capped = await call('/search-jump/api/search?q=alpha&limit=3&perSession=2')
  check(capped.json?.total === 3 && capped.json?.hits?.length === 3, 'limit=3 时结果条目数被截到 3')
  check(capped.json?.groups?.length === 2, '截断后仍保留会话分组')
  check(capped.json.groups[1]?.hits?.length === 1, '最后一组按剩余名额截断')

  // ---- A1：perSession 夹取 ----
  resetCalls()
  const perSessionHigh = await call('/search-jump/api/search?q=alpha&limit=1&perSession=99')
  check(perSessionHigh.json?.perSession === 10, 'perSession=99 夹到 10')
  check(state.calls.events[0]?.limit === 10, 'searchEvents 收到夹取后的 limit=10')
  check(perSessionHigh.json?.total === 1, 'limit=1 仍只返回 1 条')

  resetCalls()
  const perSessionLow = await call('/search-jump/api/search?q=alpha&limit=1&perSession=0')
  check(perSessionLow.json?.perSession === 1, 'perSession=0 夹到 1')
  check(state.calls.events[0]?.limit === 1, 'searchEvents 收到夹取后的 limit=1')

  resetCalls()
  const perSessionBad = await call('/search-jump/api/search?q=alpha&limit=2&perSession=abc')
  check(perSessionBad.json?.perSession === 3, 'perSession 非法值回退 3')

  // 即使后端多返回，Host 也把每个会话截到 perSession。
  resetCalls()
  state.ignoreEventLimit = true
  const forcedCap = await call('/search-jump/api/search?q=alpha&limit=10&perSession=2')
  check(
    Array.isArray(forcedCap.json?.groups) &&
      forcedCap.json.groups.every((group) => group.hits.length <= 2),
    '后端返回超额命中时仍按 perSession 截断',
  )
  check(
    forcedCap.json?.groups?.length === 3 && forcedCap.json?.total === 5,
    'perSession=2 时 3 个会话共 5 条命中',
    `groups=${forcedCap.json?.groups?.length} total=${forcedCap.json?.total}`,
  )
  state.ignoreEventLimit = false

  // ---- A2：scope 三档 ----
  resetCalls()
  const dialogScope = await call('/search-jump/api/search?q=alpha&limit=3&scope=dialog')
  const dialogTypes = typeFilterOf(state.calls.sessions.at(-1))
  check(
    dialogTypes.includes('user/message') &&
      dialogTypes.includes('assistant/message') &&
      !dialogTypes.includes('tool/call'),
    'scope=dialog 只查 user/assistant',
  )
  check(dialogScope.json?.scope === 'dialog', '响应回显 scope=dialog')

  resetCalls()
  const allScope = await call('/search-jump/api/search?q=alpha&limit=3&scope=all')
  const allTypes = typeFilterOf(state.calls.sessions.at(-1))
  check(
    ['tool/call', 'tool/result', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start']
      .every((type) => allTypes.includes(type)),
    'scope=all 包含全部 tool/* 事件类型',
  )
  check(
    allTypes.includes('user/message') && allTypes.includes('assistant/message'),
    'scope=all 同时包含 user/assistant',
  )
  check(
    typeFilterOf(state.calls.events.at(-1)).join(',') === allTypes.join(','),
    'searchEvents 使用与 searchSessions 相同的类型过滤器',
  )
  check(allScope.json?.scope === 'all', '响应回显 scope=all')

  resetCalls()
  const badScope = await call('/search-jump/api/search?q=alpha&limit=3&scope=bogus')
  check(badScope.json?.scope === 'dialog', '非法 scope 回退 dialog')
  check(!typeFilterOf(state.calls.sessions.at(-1)).includes('tool/call'), '非法 scope 使用 dialog 过滤器')

  resetCalls()
  const titleScope = await call('/search-jump/api/search?q=BETA&limit=5&scope=title')
  check(state.calls.sessions.length === 0, 'scope=title 不调用 searchSessions（不查 FTS 正文）')
  check(state.calls.lists === 1, 'scope=title 调用 listSessions')
  check(titleScope.json?.groups?.length === 1, '标题搜索每个匹配会话一组')
  const titleHit = titleScope.json?.hits?.[0] ?? {}
  check(titleHit.sessionId === 's-b' && titleHit.title === 'Beta session', '标题包含匹配且大小写不敏感')
  check(titleHit.role === 'title' && titleHit.turn === 0, '标题命中 role=title、turn=0')
  check(titleHit.eventSeq === 26 && titleHit.snippet === 'Beta session', '标题命中带标题 eventSeq 与 snippet')

  resetCalls()
  const titleMiss = await call('/search-jump/api/search?q=zzz&limit=5&scope=title')
  check(titleMiss.json?.ok === true && titleMiss.json?.hits?.length === 0, '标题无匹配时返回空结果')

  const empty = await call('/search-jump/api/search?q=%20%20&scope=all&perSession=99')
  check(empty.json?.ok === true && empty.json?.hits?.length === 0, '空查询返回空结果')
  check(empty.json?.scope === 'all' && empty.json?.perSession === 10, '空查询也回显夹取后的 scope/perSession')

  // ---- 失败与隔离 ----
  state.failSearchSessions = true
  const failed = await call('/search-jump/api/search?q=boom')
  check(failed.res.state.status === 200 && failed.json?.ok === false, 'searchSessions 故障返回 ok:false')
  check(failed.json?.error?.message === '模拟后端故障', '错误消息透传')
  state.failSearchSessions = false

  state.failEventSessions.add('s-a')
  const isolated = await call('/search-jump/api/search?q=alpha&limit=5&perSession=3')
  check(isolated.json?.ok === true, '单会话 searchEvents 失败时整体仍返回 ok:true')
  check(
    Array.isArray(isolated.json?.groups) &&
      isolated.json.groups.every((group) => group.sessionId !== 's-a'),
    '失败会话被跳过，不出现在分组里',
  )
  check(
    Array.isArray(isolated.json?.groups) &&
      isolated.json.groups.some((group) => group.sessionId === 's-b'),
    '其余会话结果保留',
  )
  state.failEventSessions.clear()

  // ---- health / method / 404 ----
  const health = await call('/search-jump/api/health')
  check(health.json?.ok === true && health.json?.service === 'dsh-search-jump', 'health 路由可用')
  check(health.json?.version === '0.2.0', 'health 版本 = 0.2.0')
  check(
    Array.isArray(health.json?.scopes) &&
      ['dialog', 'title', 'all'].every((scope) => health.json.scopes.includes(scope)),
    'health 列出三种 scope',
  )
  check(health.json?.defaultPerSession === 3, 'health 默认 perSession = 3')

  const post = await call('/search-jump/api/search?q=x', 'POST')
  check(post.res.state.status === 405, 'POST 返回 405')
  const missing = await call('/search-jump/api/nope')
  check(missing.res.state.status === 404, '未知路径返回 404')

  // 跨站防护：cross-site / Origin 与 Host 不一致拒绝；同源与无头放行。
  const crossSite = await call('/search-jump/api/search?q=x', 'GET', {
    'sec-fetch-site': 'cross-site',
  })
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

  // 最小 React 替身：只覆盖 factory/组件做纯逻辑调用所需的面。
  const fakeReact = {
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
    document: undefined,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })

  check(plugin !== null && typeof plugin === 'object', 'factory 返回插件对象')
  check(plugin?.name === 'dsh-search-jump', 'client 插件 name 正确')
  check(Array.isArray(plugin?.inject), 'client 插件 inject 数组存在')
  check(plugin?.inject?.includes('slots'), 'client inject 含 slots')
  check(plugin?.inject?.includes('uiWorkspace'), 'client inject 含 uiWorkspace')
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
  check(registrations.length === 3, 'apply 注册 3 个 slot（侧栏行 + 主面板 + 失败浮层）')
  const row = registrations.find((item) => item.options.name === 'sidebar.panellist')
  const page = registrations.find((item) => item.options.name === 'main')
  const notice = registrations.find((item) => item.options.name === 'shell.overlay')
  check(row?.options.id === 'dsh-search-jump', 'sidebar.panellist id 正确')
  check(row?.options.label === '搜索跳转', 'sidebar.panellist label = 搜索跳转')
  check(page?.options.key === 'dsh-search-jump', 'main key 正确')
  check(notice?.options.id === 'dsh-search-jump', 'shell.overlay id 正确')
  check(
    typeof row?.component === 'function' &&
      typeof page?.component === 'function' &&
      typeof notice?.component === 'function',
    '三个注册都带组件',
  )

  // ---- 分组兜底（旧版 Host 没有 groups） ----
  section('Client 分组与 scope')
  const test = plugin?.__test ?? {}
  check(Array.isArray(test.scopeOptions) && test.scopeOptions.map((item) => item.value).join(',') === 'dialog,title,all',
    'Client 提供 dialog/title/all 三档 scope')

  const fallbackGroups = test.groupsFromResponse?.({
    hits: [
      { sessionId: 'a', title: 'A', eventSeq: 1 },
      { sessionId: 'a', title: 'A', eventSeq: 2 },
      { sessionId: 'b', title: 'B', eventSeq: 3 },
    ],
  })
  check(fallbackGroups?.length === 2, '旧版扁平 hits 能兜底分成 2 组')
  check(fallbackGroups?.[0]?.hits?.length === 2, '旧版兜底保留同会话多条命中')
  check(fallbackGroups?.[1]?.sessionId === 'b', '旧版兜底按 sessionId 分组')

  const nativeGroups = test.groupsFromResponse?.({
    groups: [{ sessionId: 'a', hits: [{ sessionId: 'a', eventSeq: 1 }] }],
    hits: [{ sessionId: 'a', eventSeq: 1 }],
  })
  check(nativeGroups?.length === 1 && nativeGroups[0]?.sessionId === 'a', '新版 groups 优先使用')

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
    const idleTree = test.SearchPage({
      onClose: () => {},
      onOpenHit: () => {},
      onRetryJump: () => {},
    })
    check(idleTree?.args?.[0] === 'section', 'SearchPage 能构造出页面根节点')
    check(findElements(idleTree, 'dsj-scope').length === 3, 'SearchPage 渲染 3 个 scope 按钮')
    check(findElements(idleTree, 'dsj-retry-banner').length === 0, '无失败状态时不渲染重试 banner')

    test.jumpStore.set({
      status: 'failed', sessionId: 's-1', turn: 3, message: '目标轮次未在 15 秒内加载出来', retries: 0,
    })
    const failedTree = test.SearchPage({
      onClose: () => {},
      onOpenHit: () => {},
      onRetryJump: () => {},
    })
    check(findElements(failedTree, 'dsj-retry-banner').length === 1, '失败状态时 SearchPage 渲染重试 banner')
    test.jumpStore.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
  }

  // ---- A3：跳转稳定性 ----
  section('Client 跳转算法（假 DOM）')

  function makeFakeDom (options) {
    const settings = options ?? {}
    const targetTurn = settings.turn ?? 3
    const present = settings.present !== false
    const sessionId = settings.sessionId ?? 'session-1'
    const root = {
      getAttribute (name) {
        return name === 'data-conversation-session' ? sessionId : null
      },
    }
    const rowNode = {
      isConnected: true,
      scrollOptions: undefined,
      scrollCalls: 0,
      hasAttribute () { return false },
      getClientRects () { return [{ width: 100, height: 20 }] },
      getBoundingClientRect () { return { top: 100, bottom: 120, left: 0, right: 100 } },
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
      getBoundingClientRect () { return { top: 0, bottom: 500, left: 0, right: 800 } },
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
      querySelectorAll () { return [] },
    }
    return { document: fakeDocument, scroller, rowNode }
  }

  const jump = test.jumpToTurn
  check(typeof jump === 'function', 'client 暴露 jumpToTurn 供测试')
  check(test.jumpIntervalFor?.(0) === 300 && test.jumpIntervalFor?.(4) === 300, '跳转前 5 次间隔 300ms')
  check(test.jumpIntervalFor?.(5) === 500 && test.jumpIntervalFor?.(20) === 500, '第 6 次起间隔 500ms')

  if (typeof jump === 'function') {
    const domHit = makeFakeDom({ sessionId: 'session-1', turn: 3, present: true })
    sandbox.document = domHit.document
    const hitOk = await jump(3, {
      sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, timeoutMs: 1500,
    })
    check(hitOk === true, '目标轮次已加载：jumpToTurn 返回 true')
    check(domHit.rowNode.scrollOptions?.block === 'center', '命中后调用 scrollIntoView({block:center})')
    check(domHit.rowNode.classList.added.includes('dsj-jump-flash'), '命中后加高亮 class')
    check(domHit.scroller.scrollWrites === 0, '目标已出现：不再置顶分页，立即停止轮询')

    const domOther = makeFakeDom({ sessionId: 'session-other', turn: 3, present: true })
    sandbox.document = domOther.document
    const otherOk = await jump(3, {
      sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, maxTries: 2, timeoutMs: 200,
    })
    check(otherOk === false, '会话不匹配：jumpToTurn 返回 false')
    check(domOther.scroller.scrollWrites === 0, '会话不匹配：不滚动旧会话')
    check(domOther.rowNode.scrollOptions === undefined, '会话不匹配：不误跳旧 DOM')

    const domMissing = makeFakeDom({ turn: 3, present: false })
    sandbox.document = domMissing.document
    const missingOk = await jump(3, {
      sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, maxTries: 2, timeoutMs: 200,
    })
    check(missingOk === false, '目标缺失：jumpToTurn 返回 false')
    check(domMissing.scroller.scrollWrites >= 1, '目标缺失：持续把 scrollTop 置 0 触发分页')

    // 连续跳转：第二次高亮前先清掉上一次的 class。
    const domFirst = makeFakeDom({ sessionId: 'session-1', turn: 3, present: true })
    sandbox.document = domFirst.document
    await jump(3, { sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, timeoutMs: 1000 })
    const domSecond = makeFakeDom({ sessionId: 'session-1', turn: 4, present: true })
    sandbox.document = domSecond.document
    await jump(4, { sessionId: 'session-1', initialDelayMs: 0, intervalMs: 5, timeoutMs: 1000 })
    check(domFirst.rowNode.classList.removed.includes('dsj-jump-flash'), '连续跳转先清掉上一个高亮')
    check(domSecond.rowNode.classList.added.includes('dsj-jump-flash'), '新目标重新加高亮')
  }

  // ---- A3：失败提示与重试 ----
  section('Client 跳转失败提示与重试')
  const store = test.jumpStore
  check(store !== null && typeof store?.set === 'function', 'client 暴露 jumpStore')

  let jumpCalls = 0
  const retryOpened = []
  const controller = test.createJumpController?.({
    jump: async () => {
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
    const first = await controller.run({ sessionId: 's-1', turn: 3 })
    check(first === false, '跳转失败：run 返回 false')
    check(store.get().status === 'failed', '跳转失败：状态进入 failed')
    check(store.get().sessionId === 's-1' && store.get().turn === 3, '失败状态记录目标会话与轮次')
    check(store.get().message.includes('15'), '失败消息说明 15 秒超时', store.get().message)

    const retried = controller.retry()
    check(retried === true, '失败后 retry() 返回 true')
    await delay(20)
    check(retryOpened[0] === 's-1', 'retry 先重新打开目标会话')
    check(jumpCalls === 2, 'retry 重新执行一次跳转')
    check(store.get().status === 'idle', '重试成功：状态回到 idle')
    check(store.get().retries === 1, '重试次数被记录')
  }

  if (typeof test.JumpNotice === 'function') {
    store.set({
      status: 'failed', sessionId: 's-1', turn: 3, message: '目标轮次未在 15 秒内加载出来', retries: 0,
    })
    const failedElement = test.JumpNotice({ onRetry: () => {}, onDismiss: () => {} })
    check(failedElement?.type === 'element' && failedElement.args?.[0] === 'div', '失败时 JumpNotice 渲染提示节点')
    const children = Array.isArray(failedElement.args) ? failedElement.args.slice(2) : []
    const buttonLabels = children
      .filter((child) => child?.type === 'element' && child.args?.[0] === 'button')
      .map((child) => (child.args[2] ?? ''))
    check(buttonLabels.includes('重试') && buttonLabels.includes('关闭'), '失败提示包含“重试/关闭”两个按钮', JSON.stringify(buttonLabels))
    store.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
    check(test.JumpNotice({ onRetry: () => {}, onDismiss: () => {} }) === null, '非失败状态不渲染提示')
  }

  // 真实 jumpToTurn 失败 -> controller 进入 failed（用极短超时，纯假 DOM）。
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
    check(store.get().status === 'failed', '真实分页超时后进入 failed 状态')
    check(store.get().message.includes('15'), '真实超时消息可展示')
  }
}

async function main () {
  section('Package')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  check(pkg.name === 'dsh-search-jump', 'package name = dsh-search-jump')
  check(pkg.version === '0.2.0', 'package version = 0.2.0')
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

  const required = [
    'lib/index.js',
    'client.js',
    'cordis.patch.yml',
    'README.md',
    'locale/zh.json',
    'locale/en.json',
  ]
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
