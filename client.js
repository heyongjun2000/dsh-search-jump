// dsh-search-jump — 浏览器半边（零构建，直接由 __ModuleLoader__ 加载）。
//
// 外壳只是注册 factory；真正的插件对象在 factory 里返回：
//   { inject: ['slots', 'uiWorkspace'], apply(ctx) }
// React 走宿主的共享模块表 require('react')，不额外打包。
window.__ModuleLoader__.load({
  id: 'dsh-search-jump',
  factory: (require) => {
    const React = require('react')

    const PLUGIN_ID = 'dsh-search-jump'
    const API_SEARCH = '/search-jump/api/search'
    const SEARCH_LIMIT = 30
    // 单次请求内单会话最多返回多少条命中（Host 侧同名参数）。
    const PER_SESSION = 20
    // 每页命中条数（不是会话数）。
    const PAGE_SIZE = 25
    const SORT_MODE = 'time'
    const DEBOUNCE_MS = 250
    // 慢路径（逐页回溯）总超时与轮询间隔；快路径失败的兜底。
    const JUMP_TIMEOUT_MS = 12000
    const JUMP_FIRST_INTERVAL_MS = 250
    const JUMP_LATER_INTERVAL_MS = 400
    const JUMP_FIRST_PHASE_TRIES = 5
    const JUMP_MAX_TRIES = 40
    // 打开会话后等视图挂载的时间（快路径要点轨道，得先有 DOM）。
    const JUMP_INITIAL_DELAY_MS = 120
    // 快路径（轮次轨道）：刻度间距约 10px；先估算位置再微调。
    const RAIL_TICK_PX = 10
    const RAIL_SCROLL_TRIES = 6
    const RAIL_SCROLL_STEP_PX = 200
    const RAIL_SETTLE_MS = 50
    const RAIL_RETRY_MS = 60
    // 点了刻度后等目标轮出现：100ms 轮询、最多 3s。
    const RAIL_POLL_TIMEOUT_MS = 3000
    const RAIL_POLL_INTERVAL_MS = 100
    const HIGHLIGHT_MS = 2000

    /** 搜索范围。 */
    const SCOPE_OPTIONS = [
      { value: 'dialog', label: '对话', hint: '只搜你和 AI 的正文（不含工具调用参数与思考过程）' },
      { value: 'title', label: '标题', hint: '只按会话标题匹配，不搜正文' },
      { value: 'all', label: '全部 + 工具', hint: '正文之外还包括折叠的工具调用、工具输出等记录' },
    ]

    /** 结果视图：时间线（不分组，全局时间倒序）/ 分组（按会话）。 */
    const VIEW_OPTIONS = [
      { value: 'flat', label: '时间线' },
      { value: 'grouped', label: '分组' },
    ]
    const DEFAULT_VIEW = 'flat'

    /** 页面与高亮样式；只注入一次，卸载时移除。 */
    const STYLES = [
      '.dsj-page{display:flex;flex-direction:column;height:100%;min-height:0;box-sizing:border-box;padding:calc(var(--dsh-frame-top-clearance,24px) + 12px) clamp(16px,4vw,48px) 40px;overflow:auto;color:var(--dsw-alias-label-primary,inherit)}',
      '.dsj-inner{width:100%;max-width:920px;margin:0 auto}',
      '.dsj-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:16px}',
      '.dsj-title{margin:0;font-size:20px;line-height:28px;font-weight:600}',
      '.dsj-sub{margin:6px 0 0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary,#888)}',
      '.dsj-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:9px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;font:inherit}',
      '.dsj-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,inherit)}',
      '.dsj-searchbar{display:flex;gap:8px;align-items:center}',
      '.dsj-input{flex:1 1 auto;min-width:0;height:42px;padding:0 14px;border-radius:10px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 30%,transparent);background:var(--dsw-alias-bg-base,Canvas);color:inherit;font:inherit;font-size:14px;outline:none}',
      '.dsj-input::placeholder{color:var(--dsw-alias-label-tertiary,#999)}',
      '.dsj-input:focus{border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 18%,transparent)}',
      // type=search 的原生清除按钮会和我们自己的 × 重影，隐藏原生那个。
      '.dsj-input::-webkit-search-cancel-button,.dsj-input::-webkit-search-decoration{-webkit-appearance:none;appearance:none;display:none}',
      '.dsj-action{flex:none;height:42px;padding:0 16px;border-radius:10px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 30%,transparent);background:transparent;color:inherit;font:inherit;font-size:13px;cursor:pointer}',
      '.dsj-action:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.dsj-action:disabled{opacity:.5;cursor:default}',
      '.dsj-clear{flex:none;height:42px;width:42px;border-radius:10px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-tertiary,#888);cursor:pointer;font-size:18px;line-height:1}',
      '.dsj-clear:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:inherit}',
      '.dsj-scopes{display:flex;gap:6px;align-items:center;margin-top:10px}',
      '.dsj-scope{height:30px;padding:0 12px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 26%,transparent);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;cursor:pointer}',
      '.dsj-scope:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}',
      '.dsj-scope-active{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe)}',
      '.dsj-views{display:flex;gap:6px;align-items:center;margin-top:8px}',
      '.dsj-filter{display:inline-flex;align-items:center;gap:7px;margin-top:10px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#888);cursor:pointer;user-select:none}',
      '.dsj-filter input{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary,#4d6bfe);cursor:pointer}',
      '.dsj-view{height:28px;padding:0 12px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 26%,transparent);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;cursor:pointer}',
      '.dsj-view:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}',
      '.dsj-view-active{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe)}',
      '.dsj-flat{display:flex;flex-direction:column;gap:10px}',
      '.dsj-truncated{margin-top:10px;padding:8px 12px;border-radius:10px;border:1px solid color-mix(in srgb,#d9a441 45%,transparent);background:color-mix(in srgb,#d9a441 12%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit)}',
      '.dsj-status{min-height:18px;margin:10px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#888)}',
      '.dsj-status-error{color:var(--dsw-alias-label-danger,#d33)}',
      '.dsj-retry-banner{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:10px;padding:9px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-danger,#d33) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-label-danger,#d33) 8%,transparent);font-size:12px;line-height:18px}',
      '.dsj-retry-text{flex:1 1 260px;min-width:0}',
      '.dsj-retry-btn{flex:none;height:28px;padding:0 12px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 28%,transparent);background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}',
      '.dsj-retry-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.dsj-results{list-style:none;margin:6px 0 0;padding:0;display:flex;flex-direction:column;gap:14px}',
      '.dsj-group{display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.dsj-group-head{display:flex;align-items:center;gap:8px;min-width:0;padding:0 2px}',
      '.dsj-group-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:18px;font-weight:600;color:var(--dsw-alias-label-secondary,inherit)}',
      '.dsj-group-count{flex:none;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999)}',
      '.dsj-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:80;display:flex;align-items:center;gap:10px;max-width:min(560px,calc(100vw - 32px));box-sizing:border-box;padding:10px 12px;border-radius:12px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-danger,#d33) 35%,transparent);background:var(--dsw-alias-bg-elevated,Canvas);box-shadow:0 8px 28px rgba(0,0,0,.18);font-size:12px;line-height:18px;pointer-events:auto}',
      '.dsj-toast-text{flex:1 1 auto;min-width:0}',
      '.dsj-hit{display:block;width:100%;box-sizing:border-box;text-align:left;padding:12px 14px;border-radius:12px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 22%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-base,Canvas) 86%,transparent);color:inherit;font:inherit;cursor:pointer;transition:border-color .12s ease,background .12s ease}',
      '.dsj-hit:hover{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 45%,transparent);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}',
      '.dsj-hit:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:2px}',
      '.dsj-hit-top{display:flex;align-items:center;gap:8px;min-width:0}',
      '.dsj-hit-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;line-height:20px;font-weight:600}',
      '.dsj-badge{flex:none;display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:999px;font-size:11px;line-height:20px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 14%,transparent);color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap}',
      '.dsj-badge-turn{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 15%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe)}',
      '.dsj-hit-meta{margin-top:4px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsj-snippet{margin-top:6px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,inherit);word-break:break-word}',
      '.dsj-mark{background:color-mix(in srgb,#f2c94c 40%,transparent);color:inherit;border-radius:3px;padding:0 1px}',
      '.dsj-empty{margin:28px 0 0;text-align:center;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary,#888)}',
      '.dsj-sentinel{display:flex;align-items:center;justify-content:center;gap:10px;min-height:38px;margin-top:12px;padding:6px 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#888)}',
      '.dsj-sentinel-btn{flex:none;height:28px;padding:0 12px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 28%,transparent);background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}',
      '.dsj-sentinel-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.dsj-loading{display:inline-flex;align-items:center;gap:8px}',
      '.dsj-spinner{width:12px;height:12px;border-radius:50%;border:2px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 35%,transparent);border-top-color:var(--dsw-alias-brand-primary,#4d6bfe);animation:dsj-spin .8s linear infinite}',
      '@keyframes dsj-spin{to{transform:rotate(360deg)}}',
      '.dsj-jump-flash{animation:dsj-jump-flash 2s ease-out;outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:2px;border-radius:10px}',
      '@keyframes dsj-jump-flash{0%{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}60%{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 10%,transparent)}100%{background:transparent}}',
    ].join('\n')

    /** 安全地把样式挂到 document.head；没有 DOM 时退化为 no-op。 */
    function injectStyles () {
      if (typeof document === 'undefined' || document === null) return function () {}
      try {
        const existing = document.querySelector('style[data-plugin="' + PLUGIN_ID + '"]')
        if (existing !== null) {
          existing.textContent = STYLES
          return function () {}
        }
        const style = document.createElement('style')
        style.setAttribute('data-plugin', PLUGIN_ID)
        style.textContent = STYLES
        const parent = document.head ?? document.documentElement
        parent.appendChild(style)
        return function () {
          try { style.remove() } catch (error) { /* 忽略 */ }
        }
      } catch (error) {
        console.warn('[dsh-search-jump] 注入样式失败：', error)
        return function () {}
      }
    }

    /** 侧栏行图标（放大镜）。 */
    function SearchIcon (props) {
      const size = props !== null && typeof props === 'object' && typeof props.size === 'number' ? props.size : 16
      return React.createElement('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
      },
      React.createElement('circle', {
        cx: 7, cy: 7, r: 4.5,
        stroke: 'currentColor', strokeWidth: 1.75, fill: 'none',
      }),
      React.createElement('path', {
        d: 'M10.5 10.5 L14 14',
        stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round',
      }))
    }

    /** 关闭图标。 */
    function CloseIcon () {
      return React.createElement('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
      },
      React.createElement('path', {
        d: 'M3.5 3.5 L12.5 12.5 M12.5 3.5 L3.5 12.5',
        stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round',
      }))
    }

    /** 转义正则元字符，供高亮用。 */
    function escapeRegExp (value) {
      return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }

    /** 把命中词包成 <mark>；query 为空时原样返回。 */
    function highlightText (text, query) {
      const source = String(text ?? '')
      const needle = String(query ?? '').trim()
      if (needle === '') return source
      let parts
      try {
        parts = source.split(new RegExp('(' + escapeRegExp(needle) + ')', 'gi'))
      } catch (error) {
        return source
      }
      return parts.map((part, index) => (
        index % 2 === 1
          ? React.createElement('mark', { key: 'm' + index, className: 'dsj-mark' }, part)
          : part
      ))
    }

    /** 格式化命中时间：今天显示 HH:mm，否则 YYYY-MM-DD HH:mm。 */
    function formatTime (value) {
      if (!Number.isFinite(value) || value <= 0) return ''
      try {
        const date = new Date(value)
        const now = new Date()
        const pad = (number) => String(number).padStart(2, '0')
        const time = pad(date.getHours()) + ':' + pad(date.getMinutes())
        const sameDay = date.getFullYear() === now.getFullYear() &&
          date.getMonth() === now.getMonth() &&
          date.getDate() === now.getDate()
        if (sameDay) return time
        return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + time
      } catch (error) {
        return ''
      }
    }

    /** 角色 badge 文案。 */
    function roleLabel (role) {
      if (role === 'user') return '我'
      if (role === 'assistant') return '助手'
      if (role === 'title') return '标题'
      if (typeof role === 'string' && role.startsWith('tool/')) return '工具'
      return role === '' ? '事件' : String(role)
    }

    /** 标题兜底。 */
    function displayTitle (hit) {
      const title = typeof hit.title === 'string' ? hit.title.trim() : ''
      if (title !== '') return title
      const id = typeof hit.sessionId === 'string' ? hit.sessionId : ''
      return id === '' ? '未命名会话' : '未命名会话 · ' + id.slice(0, 12)
    }

    /**
     * 跳转状态（模块级）：面板与 shell.overlay 的浮层都订阅它。
     * status: idle | running | failed
     */
    const jumpStore = {
      state: {
        status: 'idle',
        sessionId: '',
        turn: 0,
        message: '',
        retries: 0,
      },
      listeners: new Set(),
      get () { return this.state },
      set (patch) {
        this.state = { ...this.state, ...patch }
        for (const listener of this.listeners) {
          try { listener() } catch (error) { /* 忽略 */ }
        }
      },
      subscribe (listener) {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      },
    }

    /** 订阅跳转状态的 hook。 */
    function useJumpState () {
      const [, force] = React.useReducer((value) => value + 1, 0)
      React.useEffect(function () {
        return jumpStore.subscribe(force)
      }, [])
      return jumpStore.get()
    }

    /** 一个结果行。 */
    function HitRow (props) {
      const hit = props.hit
      const query = props.query
      const turn = Number(hit.turn)
      const isTitle = hit.role === 'title'
      const hasTurn = Number.isFinite(turn) && turn > 0
      const time = formatTime(Number(hit.time))
      const snippet = typeof hit.snippet === 'string' ? hit.snippet : ''
      const meta = [
        time,
        typeof hit.sessionId === 'string' ? hit.sessionId.slice(0, 12) : '',
      ].filter((part) => part !== '').join(' · ')

      return React.createElement('button', {
        type: 'button',
        className: 'dsj-hit',
        title: hasTurn ? '打开会话并跳到第 ' + turn + ' 轮' : '打开会话',
        onClick: function () {
          if (typeof props.onOpen === 'function') props.onOpen({ ...hit, query })
        },
      },
      React.createElement('span', { className: 'dsj-hit-top' },
        React.createElement('span', { className: 'dsj-hit-title' }, displayTitle(hit)),
        React.createElement('span', { className: 'dsj-badge' }, roleLabel(hit.role)),
        React.createElement('span', { className: 'dsj-badge dsj-badge-turn' },
          isTitle ? '标题命中' : (hasTurn ? '第 ' + turn + ' 轮' : '轮次未知')),
        Number(hit.branchCount) > 1
          ? React.createElement('span', {
            className: 'dsj-badge',
            title: '同一对话的 ' + hit.branchCount + ' 个分支里都有这段内容',
          }, hit.branchCount + ' 个分支')
          : null,
      ),
      meta !== '' ? React.createElement('span', { className: 'dsj-hit-meta' }, meta) : null,
      React.createElement('span', { className: 'dsj-snippet' },
        snippet === '' ? '（无片段）' : highlightText(snippet, query)),
      )
    }

    /** 把响应整理成分组；兼容没有 groups 的旧版 Host。 */
    function groupsFromResponse (body) {
      if (Array.isArray(body?.groups) && body.groups.length > 0) {
        return body.groups.filter(function (group) {
          return group !== null && typeof group === 'object' &&
            Array.isArray(group.hits) && group.hits.length > 0
        })
      }
      const list = Array.isArray(body?.hits) ? body.hits : []
      const groups = []
      let current = null
      for (const hit of list) {
        if (hit === null || typeof hit !== 'object') continue
        if (current === null || current.sessionId !== hit.sessionId) {
          current = {
            sessionId: typeof hit.sessionId === 'string' ? hit.sessionId : '',
            title: typeof hit.title === 'string' ? hit.title : '',
            hits: [],
          }
          groups.push(current)
        }
        current.hits.push(hit)
      }
      return groups
    }

    /** 当前 scope 对应文案。 */
    function scopeLabel (scope) {
      const found = SCOPE_OPTIONS.find((option) => option.value === scope)
      return found === undefined ? '对话' : found.label
    }

    /** 归一 flat 响应里的命中数组；缺字段的条目直接跳过。 */
    function hitsFromResponse (body) {
      const list = Array.isArray(body?.hits) ? body.hits : []
      return list.filter(function (hit) {
        return hit !== null && typeof hit === 'object' && typeof hit.sessionId === 'string'
      })
    }

    /**
     * flat 视图追加：按 (sessionId, eventSeq, role) 去重，保持到达顺序。
     * Host 的 flat 分片本来就是全局时间倒序，所以只 append 即可。
     */
    function appendHits (existing, incoming) {
      const out = Array.isArray(existing) ? existing.slice() : []
      const seen = new Set(out.map(function (hit) {
        return String(hit.sessionId) + ':' + String(hit.eventSeq) + ':' + String(hit.role)
      }))
      for (const hit of Array.isArray(incoming) ? incoming : []) {
        if (hit === null || typeof hit !== 'object') continue
        const key = String(hit.sessionId) + ':' + String(hit.eventSeq) + ':' + String(hit.role)
        if (seen.has(key)) continue
        seen.add(key)
        out.push(hit)
      }
      return out
    }

    /** 空结果文案。 */
    function emptyText (scope, query) {
      if (scope === 'title') return '没有标题包含「' + query + '」的会话。'
      if (scope === 'all') return '没有找到含「' + query + '」的对话或工具结果。'
      return '没有找到含「' + query + '」的对话。'
    }

    /**
     * 合并新一页分组：同 sessionId 复用组头，命中按“追加到组末尾”合并并去重。
     *
     * v0.4 起 Host 是命中级分页：同一会话的命中会跨多页陆续到达，且每页内部
     * 已按事件时间**倒序**排列（越新越靠前），续页只会送来更旧的命中，所以这里
     * 只追加、不重排——已经渲染出来的行不会跳动。
     */
    function mergeGroups (existing, incoming) {
      const out = (Array.isArray(existing) ? existing : []).map(function (group) {
        return {
          ...group,
          hits: Array.isArray(group.hits) ? group.hits.slice() : [],
        }
      })
      const index = new Map()
      out.forEach(function (group, at) { index.set(group.sessionId, at) })

      for (const group of Array.isArray(incoming) ? incoming : []) {
        if (group === null || typeof group !== 'object') continue
        const at = index.get(group.sessionId)
        if (at === undefined) {
          index.set(group.sessionId, out.length)
          out.push({
            ...group,
            hits: Array.isArray(group.hits) ? group.hits.slice() : [],
          })
          continue
        }
        const target = out[at]
        const seen = new Set(target.hits.map(function (hit) {
          return String(hit.eventSeq) + ':' + String(hit.role)
        }))
        for (const hit of Array.isArray(group.hits) ? group.hits : []) {
          const key = String(hit.eventSeq) + ':' + String(hit.role)
          if (seen.has(key)) continue
          seen.add(key)
          target.hits.push(hit)
        }
        if (!target.title && group.title) target.title = group.title
        if (!Number.isFinite(target.hitTotal) && Number.isFinite(group.hitTotal)) {
          target.hitTotal = group.hitTotal
        }
        if (group.hitTruncated === true) target.hitTruncated = true
      }
      return out
    }

    /** 连续空页自动续拉策略：最多连续 3 次，之后暂停等用户手动继续。 */
    function autoContinuePlan (emptyStreak, hasMore, pageHasGroups) {
      if (pageHasGroups) return { emptyStreak: 0, autoContinue: false, paused: false }
      if (hasMore !== true) return { emptyStreak: 0, autoContinue: false, paused: false }
      const next = (Number.isFinite(emptyStreak) ? emptyStreak : 0) + 1
      return {
        emptyStreak: next,
        autoContinue: next < 3,
        paused: next >= 3,
      }
    }

    /** 可取消请求：新请求会 abort 上一个，组件卸载/改查询时统一 abort。 */
    function createRequestTracker () {
      let current = null
      return {
        begin: function () {
          if (current !== null) {
            try { current.abort() } catch (error) { /* 忽略 */ }
          }
          current = typeof AbortController === 'function' ? new AbortController() : null
          return current
        },
        finish: function (controller) {
          if (current === controller) current = null
        },
        abort: function () {
          if (current !== null) {
            try { current.abort() } catch (error) { /* 忽略 */ }
            current = null
          }
        },
      }
    }

    function isAbortError (failure) {
      return failure?.name === 'AbortError' || failure?.code === 'ABORT_ERR'
    }

    /** 发一页请求；失败抛出带 code 的 Error。 */
    async function requestPage (options) {
      const params = new URLSearchParams()
      params.set('q', options.text)
      params.set('scope', options.scope)
      params.set('sort', SORT_MODE)
      params.set('view', options.view ?? DEFAULT_VIEW)
      params.set('archived', options.archived === true ? 'include' : 'exclude')
      params.set('dedupe', options.dedupe === true ? '1' : '0')
      params.set('perSession', String(PER_SESSION))
      params.set('pageSize', String(PAGE_SIZE))
      params.set('limit', String(SEARCH_LIMIT))
      if (typeof options.cursor === 'string' && options.cursor !== '') {
        params.set('cursor', options.cursor)
      }
      const response = await fetch(API_SEARCH + '?' + params.toString(), {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      const body = await response.json().catch(function () { return null })
      if (!response.ok) {
        const failure = new Error(body?.error?.message ?? ('HTTP ' + response.status))
        failure.code = body?.error?.code
        throw failure
      }
      if (body === null || body.ok !== true) {
        const failure = new Error(body?.error?.message ?? '搜索失败')
        failure.code = body?.error?.code
        throw failure
      }
      return body
    }

    /** 主面板：输入 + 防抖首搜 + 时间线/分组无限滚动。 */
    function SearchPage (props) {
      const [query, setQuery] = React.useState('')
      const [scope, setScope] = React.useState('dialog')
      const [view, setView] = React.useState(DEFAULT_VIEW)
      const [withArchived, setWithArchived] = React.useState(false)
      const [mergeDuplicates, setMergeDuplicates] = React.useState(false)
      const [groups, setGroups] = React.useState([])
      const [flatHits, setFlatHits] = React.useState([])
      const [truncated, setTruncated] = React.useState(false)
      const [scannedSessions, setScannedSessions] = React.useState(0)
      const [totalAvailable, setTotalAvailable] = React.useState(0)
      const [status, setStatus] = React.useState('idle')
      const [error, setError] = React.useState('')
      const [hasMore, setHasMore] = React.useState(false)
      const [loadingMore, setLoadingMore] = React.useState(false)
      const [loadMoreError, setLoadMoreError] = React.useState('')
      const [autoPaused, setAutoPaused] = React.useState(false)
      const jumpState = useJumpState()

      const pageRef = React.useRef(null)
      const sentinelRef = React.useRef(null)
      const inputRef = React.useRef(null)
      const timerRef = React.useRef(null)
      const seqRef = React.useRef(0)
      const trackerRef = React.useRef(null)
      if (trackerRef.current === null) trackerRef.current = createRequestTracker()
      const queryRef = React.useRef('')
      const scopeRef = React.useRef('dialog')
      const viewRef = React.useRef(DEFAULT_VIEW)
      const archivedRef = React.useRef(false)
      const dedupeRef = React.useRef(false)
      const cursorRef = React.useRef(null)
      const hasMoreRef = React.useRef(false)
      const loadingRef = React.useRef(false)
      const autoEmptyRef = React.useRef(0)
      const loadMoreRef = React.useRef(null)

      queryRef.current = query.trim()
      scopeRef.current = scope
      viewRef.current = view

      /**
       * 把一页响应落到状态里：flat 追加命中、grouped 合并分组。
       * @returns {number} 本页新增条目数（用于空页续拉判断）
       */
      const applyPage = React.useCallback(function (body, replace) {
        const isFlat = (body?.view ?? viewRef.current) === 'flat'
        if (isFlat) {
          const incoming = hitsFromResponse(body)
          setFlatHits(function (previous) { return replace ? incoming : appendHits(previous, incoming) })
          if (replace) setGroups([])
          if (Number.isFinite(body?.totalHits)) setTotalAvailable(body.totalHits)
          if (Number.isFinite(body?.scannedSessions)) setScannedSessions(body.scannedSessions)
          if (body?.truncated === true) setTruncated(true)
          else if (replace) setTruncated(false)
          return incoming.length
        }
        const incoming = groupsFromResponse(body)
        setGroups(function (previous) { return replace ? incoming : mergeGroups(previous, incoming) })
        if (replace) {
          setFlatHits([])
          setTruncated(false)
          setTotalAvailable(0)
          setScannedSessions(0)
        }
        return incoming.length
      }, [])

      React.useEffect(function () {
        try { inputRef.current?.focus?.() } catch (error) { /* 忽略 */ }
        return function () {
          try { trackerRef.current.abort() } catch (error) { /* 忽略 */ }
          seqRef.current += 1
        }
      }, [])

      /** 加载下一页：自动续拉最多 3 个空页；manual=true 时重置空页计数。 */
      const loadMore = React.useCallback(async function (manual) {
        if (loadingRef.current || hasMoreRef.current !== true || cursorRef.current === null) return
        const seq = seqRef.current
        loadingRef.current = true
        setLoadingMore(true)
        setLoadMoreError('')

        let cursor = cursorRef.current
        let emptyStreak = manual === true ? 0 : autoEmptyRef.current
        if (manual === true) {
          autoEmptyRef.current = 0
          setAutoPaused(false)
        }
        let appended = false

        try {
          for (let attempt = 0; attempt < 4; attempt += 1) {
            if (seq !== seqRef.current) return
            if (cursor === null || cursor === undefined) {
              hasMoreRef.current = false
              setHasMore(false)
              break
            }
            const controller = trackerRef.current.begin()
            let body
            try {
              body = await requestPage({
                text: queryRef.current,
                scope: scopeRef.current,
                view: viewRef.current,
                archived: archivedRef.current,
                dedupe: dedupeRef.current,
                cursor,
                signal: controller === null ? undefined : controller.signal,
              })
            } finally {
              trackerRef.current.finish(controller)
            }
            if (seq !== seqRef.current || body === null) return

            if (body.cursorReset === true) {
              const count = applyPage(body, true)
              cursor = body.nextCursor ?? null
              cursorRef.current = cursor
              const more = body.hasMore === true
              hasMoreRef.current = more
              setHasMore(more)
              emptyStreak = 0
              autoEmptyRef.current = 0
              appended = count > 0
              if (more && count === 0) setAutoPaused(true)
              break
            }

            const count = applyPage(body, false)
            if (count > 0) appended = true
            cursor = body.nextCursor ?? null
            cursorRef.current = cursor
            const more = body.hasMore === true
            hasMoreRef.current = more
            setHasMore(more)

            const plan = autoContinuePlan(emptyStreak, more, count > 0)
            emptyStreak = plan.emptyStreak
            autoEmptyRef.current = emptyStreak
            if (plan.paused) setAutoPaused(true)
            if (count > 0 || plan.autoContinue !== true) break
          }
          if (appended) setAutoPaused(false)
        } catch (failure) {
          if (seq === seqRef.current && isAbortError(failure) !== true) {
            setLoadMoreError(failure instanceof Error ? failure.message : String(failure))
          }
        } finally {
          if (seq === seqRef.current) {
            loadingRef.current = false
            setLoadingMore(false)
          }
        }
      }, [])
      loadMoreRef.current = loadMore

      /** 首屏/换词/换范围/换视图：取消在途请求，重置列表后拉第一页。 */
      const loadFirstPage = React.useCallback(async function (text, activeScope, activeView) {
        const seq = seqRef.current + 1
        seqRef.current = seq
        trackerRef.current.abort()
        queryRef.current = text
        scopeRef.current = activeScope
        viewRef.current = activeView
        archivedRef.current = withArchived
        dedupeRef.current = mergeDuplicates
        cursorRef.current = null
        hasMoreRef.current = false
        loadingRef.current = false
        autoEmptyRef.current = 0
        setGroups([])
        setFlatHits([])
        setTruncated(false)
        setTotalAvailable(0)
        setScannedSessions(0)
        setHasMore(false)
        setLoadingMore(false)
        setLoadMoreError('')
        setAutoPaused(false)
        if (text === '') {
          setStatus('idle')
          setError('')
          return
        }

        setStatus('searching')
        setError('')
        const controller = trackerRef.current.begin()
        try {
          const body = await requestPage({
            text,
            scope: activeScope,
            view: activeView,
            archived: withArchived,
            dedupe: mergeDuplicates,
            cursor: null,
            signal: controller === null ? undefined : controller.signal,
          })
          if (seq !== seqRef.current || body === null) return
          const count = applyPage(body, true)
          cursorRef.current = body.nextCursor ?? null
          const more = body.hasMore === true
          hasMoreRef.current = more
          setHasMore(more)
          setStatus('done')
          if (body.cursorReset === true) {
            setAutoPaused(false)
          }
          if (count === 0 && more) void loadMoreRef.current?.(false)
        } catch (failure) {
          if (seq === seqRef.current && isAbortError(failure) !== true) {
            setStatus('error')
            setError(failure instanceof Error ? failure.message : String(failure))
          }
        } finally {
          trackerRef.current.finish(controller)
        }
      }, [applyPage])

      // 250ms 防抖；query/scope/view 变化立即取消旧请求并清空列表。
      React.useEffect(function () {
        trackerRef.current.abort()
        seqRef.current += 1
        queryRef.current = query.trim()
        scopeRef.current = scope
        viewRef.current = view
        archivedRef.current = withArchived
        dedupeRef.current = mergeDuplicates
        cursorRef.current = null
        hasMoreRef.current = false
        loadingRef.current = false
        autoEmptyRef.current = 0
        setGroups([])
        setFlatHits([])
        setTruncated(false)
        setTotalAvailable(0)
        setScannedSessions(0)
        setHasMore(false)
        setLoadingMore(false)
        setLoadMoreError('')
        setAutoPaused(false)

        const text = query.trim()
        if (text === '') {
          setStatus('idle')
          setError('')
          return function () {}
        }
        setStatus('searching')
        setError('')
        timerRef.current = setTimeout(function () {
          timerRef.current = null
          void loadFirstPage(text, scope, view)
        }, DEBOUNCE_MS)
        return function () {
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current)
            timerRef.current = null
          }
        }
      }, [query, scope, view, withArchived, mergeDuplicates, loadFirstPage])

      // 结果底部 sentinel：进入视野就加载下一页。
      React.useEffect(function () {
        if (typeof IntersectionObserver !== 'function') return
        const root = pageRef.current
        const target = sentinelRef.current
        if (root === null || target === null) return
        if (status !== 'done' || hasMore !== true || loadingMore || autoPaused || loadMoreError !== '') return
        const observer = new IntersectionObserver(function (entries) {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              void loadMoreRef.current?.(false)
              break
            }
          }
        }, { root, rootMargin: '160px' })
        observer.observe(target)
        return function () { observer.disconnect() }
      }, [status, hasMore, loadingMore, autoPaused, loadMoreError, groups.length, flatHits.length, view])

      const onKeyDown = React.useCallback(function (event) {
        if (event.nativeEvent?.isComposing === true) return
        if (event.key === 'Enter') {
          event.preventDefault()
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current)
            timerRef.current = null
          }
          void loadFirstPage(query.trim(), scope, view)
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          props.onClose?.()
        }
      }, [query, scope, view, loadFirstPage, props])

      const clear = React.useCallback(function () {
        setQuery('')
        trackerRef.current.abort()
        seqRef.current += 1
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
        cursorRef.current = null
        hasMoreRef.current = false
        loadingRef.current = false
        autoEmptyRef.current = 0
        setGroups([])
        setFlatHits([])
        setTruncated(false)
        setTotalAvailable(0)
        setScannedSessions(0)
        setHasMore(false)
        setLoadingMore(false)
        setLoadMoreError('')
        setAutoPaused(false)
        setStatus('idle')
        setError('')
        try { inputRef.current?.focus?.() } catch (error) { /* 忽略 */ }
      }, [])

      const sessionCount = view === 'flat' ? new Set(flatHits.map(hit => hit.sessionId)).size : groups.length
      const totalHits = view === 'flat' ? flatHits.length : groups.reduce(function (sum, group) {
        return sum + (Array.isArray(group.hits) ? group.hits.length : 0)
      }, 0)

      let statusText = ''
      if (status === 'searching') statusText = '搜索中…'
      else if (status === 'done') {
        statusText = '已加载 ' + totalHits + ' 条命中 / ' + sessionCount + ' 个会话'
        if (hasMore && !autoPaused && loadMoreError === '' && !loadingMore) statusText += ' · 向下滚动加载更多'
      } else if (status === 'error') statusText = '搜索失败：' + error
      else statusText = '输入关键词后回车；当前范围：' + scopeLabel(scope)

      let sentinelContent = null
      if (loadingMore) {
        sentinelContent = React.createElement('span', { className: 'dsj-loading' },
          React.createElement('span', { className: 'dsj-spinner' }),
          '正在加载…')
      } else if (loadMoreError !== '') {
        sentinelContent = React.createElement(React.Fragment, null,
          React.createElement('span', null, '加载失败：' + loadMoreError),
          React.createElement('button', {
            type: 'button',
            className: 'dsj-sentinel-btn',
            onClick: function () { void loadMore(true) },
          }, '重试'))
      } else if (autoPaused) {
        sentinelContent = React.createElement(React.Fragment, null,
          React.createElement('span', null, '已自动扫描 3 页，暂未找到更多结果'),
          React.createElement('button', {
            type: 'button',
            className: 'dsj-sentinel-btn',
            onClick: function () { void loadMore(true) },
          }, '继续搜索'))
      } else if (status === 'done' && hasMore) {
        sentinelContent = React.createElement('span', null, '向下滚动加载更多')
      } else if (status === 'done' && groups.length > 0) {
        sentinelContent = React.createElement('span', null, '没有更多了')
      }

      return React.createElement('section', { ref: pageRef, className: 'dsj-page' },
        React.createElement('div', { className: 'dsj-inner' },
          React.createElement('header', { className: 'dsj-head' },
            React.createElement('div', null,
              React.createElement('h2', { className: 'dsj-title' }, '搜索跳转'),
              React.createElement('p', { className: 'dsj-sub' },
                '跨会话全文搜索；点击结果打开会话并自动滚到命中的那一轮。'),
            ),
            React.createElement('button', {
              type: 'button',
              className: 'dsj-close',
              title: '关闭',
              'aria-label': '关闭',
              onClick: function () { props.onClose?.() },
            }, React.createElement(CloseIcon)),
          ),
          React.createElement('div', { className: 'dsj-searchbar' },
            React.createElement('input', {
              ref: inputRef,
              className: 'dsj-input',
              type: 'search',
              value: query,
              placeholder: '搜索所有会话的对话内容…',
              spellCheck: false,
              autoComplete: 'off',
              onChange: function (event) { setQuery(event.target.value) },
              onKeyDown: onKeyDown,
              'aria-label': '搜索关键词',
            }),
            query !== ''
              ? React.createElement('button', {
                type: 'button',
                className: 'dsj-clear',
                title: '清空',
                'aria-label': '清空',
                onClick: clear,
              }, '×')
              : null,
            React.createElement('button', {
              type: 'button',
              className: 'dsj-action',
              disabled: status === 'searching' || query.trim() === '',
              onClick: function () {
                if (timerRef.current !== null) {
                  clearTimeout(timerRef.current)
                  timerRef.current = null
                }
                void loadFirstPage(query.trim(), scope)
              },
            }, '搜索'),
          ),
          React.createElement('div', {
            className: 'dsj-scopes',
            role: 'group',
            'aria-label': '搜索范围',
          }, SCOPE_OPTIONS.map(function (option) {
            const active = scope === option.value
            return React.createElement('button', {
              key: option.value,
              type: 'button',
              className: 'dsj-scope' + (active ? ' dsj-scope-active' : ''),
              'aria-pressed': active,
              title: option.hint ?? '',
              onClick: function () { setScope(option.value) },
            }, option.label)
          })),
          React.createElement('label', {
            className: 'dsj-filter',
            title: '默认不搜索归档会话；勾选后连归档内容一起搜',
          },
          React.createElement('input', {
            type: 'checkbox',
            checked: withArchived,
            onChange: function (event) { setWithArchived(event.target.checked) },
          }),
          React.createElement('span', null, '包含已归档会话')),
          React.createElement('label', {
            className: 'dsj-filter',
            title: '默认每个分支都是独立结果（与网页版一致）；勾选后把内容完全相同的分支合并成一条',
          },
          React.createElement('input', {
            type: 'checkbox',
            checked: mergeDuplicates,
            onChange: function (event) { setMergeDuplicates(event.target.checked) },
          }),
          React.createElement('span', null, '合并重复分支结果')),
          React.createElement('p', {
            className: 'dsj-status' + (status === 'error' ? ' dsj-status-error' : ''),
            role: status === 'error' ? 'alert' : 'status',
          }, statusText),
          truncated === true
            ? React.createElement('div', {
              className: 'dsj-truncated',
              role: 'status',
            }, '结果可能不完整：已达到命中条数上限，可缩小范围或换一个关键词。')
            : null,
          jumpState.status === 'failed'
            ? React.createElement('div', { className: 'dsj-retry-banner', role: 'alert' },
              React.createElement('span', { className: 'dsj-retry-text' },
                '第 ' + jumpState.turn + ' 轮定位提示：' + jumpState.message),
              React.createElement('button', {
                type: 'button',
                className: 'dsj-retry-btn',
                onClick: function () { props.onRetryJump?.() },
              }, '重试'),
              React.createElement('button', {
                type: 'button',
                className: 'dsj-retry-btn',
                onClick: function () { jumpStore.set({ status: 'idle', message: '' }) },
              }, '关闭'),
            )
            : null,
          (view === 'flat' ? flatHits.length > 0 : groups.length > 0)
            ? React.createElement('div', { className: 'dsj-results' },
              view === 'flat'
                ? flatHits.map(function (hit, hitIndex) {
                  return React.createElement(HitRow, {
                    key: (hit.sessionId ?? 'hit') + ':' + (hit.eventSeq ?? hitIndex) + ':' + (hit.role ?? '') + ':' + hitIndex,
                    hit: hit,
                    query: query.trim(),
                    onOpen: props.onOpenHit,
                  })
                })
                : groups.map(function (group) {
                const groupHits = Array.isArray(group.hits) ? group.hits : []
                const countText = '共 ' + groupHits.length + ' 条命中' +
                  (group.hitTruncated === true ? '（已达单会话上限）' : '')
                return React.createElement('section', {
                  key: group.sessionId ?? groupHits[0]?.sessionId ?? 'group',
                  className: 'dsj-group',
                },
                React.createElement('div', { className: 'dsj-group-head' },
                  React.createElement('span', { className: 'dsj-group-title' },
                    displayTitle({ title: group.title, sessionId: group.sessionId })),
                  React.createElement('span', { className: 'dsj-group-count' }, countText),
                ),
                groupHits.map(function (hit, hitIndex) {
                  return React.createElement(HitRow, {
                    key: (hit.sessionId ?? 'hit') + ':' + (hit.eventSeq ?? hitIndex) + ':' + (hit.role ?? '') + ':' + hitIndex,
                    hit: hit,
                    query: query.trim(),
                    onOpen: props.onOpenHit,
                  })
                }),
                )
              }),
            )
            : (status === 'done' && !loadingMore
              ? React.createElement('p', { className: 'dsj-empty' }, emptyText(scope, query.trim()))
              : null),
          React.createElement('div', {
            ref: sentinelRef,
            className: 'dsj-sentinel',
          }, sentinelContent),
        ),
      )
    }


    /* ------------------------------------------------------------------ 跳转 */

    /** 单调递增的跳转代际：新的跳转会让旧的轮询自动退出。 */
    let jumpGeneration = 0
    /** 最近一次跳转失败卡在哪一步；成功时清空，供面板横幅显示。 */
    let lastJumpFailure = ''

    function sleep (ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms) })
    }

    function findScroller () {
      if (typeof document === 'undefined' || document === null) return null
      try {
        const direct = document.querySelector('[data-conversation-scroll]')
        if (direct !== null) return direct
      } catch (error) { /* ignore */ }
      // Fallback: walk up from any message row to its scrollable ancestor.
      try {
        const row = document.querySelector('[data-chat-turn]')
        let node = row === null ? null : row.parentElement
        while (node !== null && node !== undefined) {
          const style = window.getComputedStyle(node)
          const scrollable = (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
            node.scrollHeight > node.clientHeight + 20
          if (scrollable) return node
          node = node.parentElement
        }
      } catch (error) { /* ignore */ }
      return null
    }

    function normalizePassageText (text) {
      return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
    }

    /** 在已渲染正文中定位，容忍换行和全半角差异。 */
    function matchingPassage (row, hit) {
      const needle = normalizePassageText(hit?.query)
      if (!needle) return row
      const kind = row.getAttribute?.('data-chat-flow-kind')
      if (['assistant', 'user', 'tool'].includes(kind) && hit.role && kind !== hit.role &&
        !(kind === 'tool' && hit.role.startsWith('tool/'))) return null

      const parts = String(hit.snippet ?? '').split(/…|\.\.\./).map(normalizePassageText)
        .filter(part => part.includes(needle))
      const candidates = Array.from(row.querySelectorAll?.('p,li,pre,td,blockquote,h1,h2,h3,h4') ?? [])
        .filter(element => element.getClientRects().length > 0)
        .map(element => ({ element, text: normalizePassageText(element.innerText) }))
        .filter(candidate => candidate.text.includes(needle))
      return candidates.find(candidate => parts.some(part => candidate.text.includes(part)))?.element
        ?? candidates[0]?.element
        ?? (normalizePassageText(row.innerText).includes(needle) ? row : null)
    }

    function findTurnRow (scroller, turn, hit) {
      if (scroller === null) return null
      let rows
      try {
        rows = scroller.querySelectorAll('[data-chat-turn="' + String(turn) + '"]')
      } catch (error) {
        return null
      }
      for (const row of rows) {
        if (row.hasAttribute('hidden')) continue
        try {
          if (typeof row.getClientRects === 'function' && row.getClientRects().length === 0) continue
        } catch (error) { /* 忽略 */ }
        const passage = matchingPassage(row, hit)
        if (passage !== null) return passage
      }
      return null
    }

    /** 当前滚动容器是否已经切到目标会话（没有该标记时保持向后兼容）。 */
    function isTargetSession (scroller, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return true
      try {
        const root = scroller.closest('[data-conversation-session]')
        if (root === null) return true
        return root.getAttribute('data-conversation-session') === sessionId
      } catch (error) {
        return true
      }
    }

    /* --------------------------------------------- 轮次轨道（跳转快路径） */

    /** 是否开启诊断日志：window.__DSJ_DEBUG__ === true。 */
    function isDebugEnabled () {
      try {
        return typeof window !== 'undefined' && window !== null && window.__DSJ_DEBUG__ === true
      } catch (error) {
        return false
      }
    }

    /** 诊断日志：只在 __DSJ_DEBUG__ 打开时输出，且自身永不抛错。 */
    function debugLog (...parts) {
      if (!isDebugEnabled()) return
      try { console.log('[dsh-search-jump]', ...parts) } catch (error) { /* 忽略 */ }
    }

    /** 跳转耗时日志：mode = rail（轨道快路径）/ scroll（逐页回溯慢路径）。 */
    function logJumpDone (mode, turn, startedAt) {
      if (!isDebugEnabled()) return
      try {
        console.log('[dsh-search-jump] jump done', { mode, turn, ms: Date.now() - startedAt })
      } catch (error) { /* 忽略 */ }
    }

    /**
     * 从刻度的 aria-label 读轮次号。
     * 中文：「跳转到第 3 轮」/「加载并跳转到第 3 轮」；英文兜底：「… turn 3」。
     * @returns {number} 轮次号，解析不出返回 0
     */
    function railLabelTurn (button) {
      let label = ''
      try {
        label = typeof button?.getAttribute === 'function' ? button.getAttribute('aria-label') : ''
      } catch (error) {
        label = ''
      }
      if (typeof label !== 'string' || label === '') return 0
      const chinese = /第\s*(\d+)\s*轮/.exec(label)
      if (chinese !== null) {
        const value = Number(chinese[1])
        if (Number.isFinite(value) && value > 0) return value
      }
      const english = /\bturn\s+(\d+)\b/i.exec(label)
      if (english !== null) {
        const value = Number(english[1])
        if (Number.isFinite(value) && value > 0) return value
      }
      return 0
    }

    /** 读刻度的 data-index；缺失或非法返回 NaN。 */
    function railDataIndex (button) {
      try {
        const raw = typeof button?.getAttribute === 'function' ? button.getAttribute('data-index') : null
        if (raw === null || raw === undefined || raw === '') return Number.NaN
        return Number(raw)
      } catch (error) {
        return Number.NaN
      }
    }

    /** 元素是不是可滚动容器（overflow-y: auto|scroll 且内容比视口高）。 */
    function isScrollableBox (node) {
      if (node === null || node === undefined) return false
      let overflowY = ''
      try {
        const inline = node.style === undefined || node.style === null ? '' : node.style.overflowY
        if (typeof inline === 'string' && inline !== '') overflowY = inline
      } catch (error) {
        overflowY = ''
      }
      if (overflowY === '') {
        try {
          if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
            const computed = window.getComputedStyle(node)
            overflowY = typeof computed?.overflowY === 'string' ? computed.overflowY : ''
          }
        } catch (error) {
          overflowY = ''
        }
      }
      if (overflowY !== 'auto' && overflowY !== 'scroll') return false
      try {
        return Number(node.scrollHeight) > Number(node.clientHeight) + 1
      } catch (error) {
        return false
      }
    }

    /** 从任意一个刻度按钮向上找轨道的滚动容器；找不到返回 null。 */
    function findRailScroller (button) {
      let node = null
      try {
        node = button === null || button === undefined ? null : (button.parentElement ?? null)
      } catch (error) {
        node = null
      }
      for (let depth = 0; node !== null && node !== undefined && depth < 40; depth += 1) {
        if (isScrollableBox(node)) return node
        try { node = node.parentElement ?? null } catch (error) { node = null }
      }
      return null
    }

    /** 当前挂载的刻度按钮：data-index 优先，再用 aria-label 补齐。 */
    function queryRailButtons (root) {
      const scope = root !== null && root !== undefined && typeof root.querySelectorAll === 'function'
        ? root
        : (typeof document === 'undefined' || document === null ? null : document)
      const out = []
      if (scope === null) return out
      const seen = new Set()
      const push = function (button) {
        if (button === null || button === undefined || seen.has(button)) return
        seen.add(button)
        out.push(button)
      }
      try {
        for (const button of Array.from(scope.querySelectorAll('button[data-index]'))) push(button)
      } catch (error) { /* 忽略 */ }
      try {
        for (const button of Array.from(scope.querySelectorAll('button[aria-label]'))) {
          if (railLabelTurn(button) > 0) push(button)
        }
      } catch (error) { /* 忽略 */ }
      return out
    }

    /**
     * 用已挂载刻度反推 data-index 与轮次的对应关系。
     * DSH 源码里 index 是轨道 items 的下标（按轮次顺序），通常 index = turn - 1；
     * 这里拿「同时带 data-index 和可解析 aria-label」的刻度算 delta，版本有偏差也不会点错。
     * @returns {{confirmed: boolean, delta: number, conflict: boolean, sampled: number}}
     */
    function railIndexMapping (root) {
      let delta = null
      let sampled = 0
      for (const button of queryRailButtons(root)) {
        const index = railDataIndex(button)
        const turn = railLabelTurn(button)
        if (!Number.isFinite(index) || !(turn > 0)) continue
        const current = index - (turn - 1)
        sampled += 1
        if (delta === null) delta = current
        else if (delta !== current) return { confirmed: false, delta: 0, conflict: true, sampled }
      }
      if (sampled === 0) return { confirmed: false, delta: 0, conflict: false, sampled: 0 }
      return { confirmed: true, delta: delta ?? 0, conflict: false, sampled }
    }

    /** 目标轮在轨道里的期望下标；映射未确认时按 index = turn - 1 估算。 */
    function railExpectedIndex (turn, mapping) {
      const delta = mapping !== null && mapping !== undefined && Number.isFinite(mapping.delta) ? mapping.delta : 0
      return turn - 1 + delta
    }

    /**
     * 在已挂载刻度里找目标按钮。
     * 1) 已确认 index ↔ turn 对应时，优先按 data-index 取；
     * 2) 否则（或没取到）用 aria-label 精确匹配；
     * 3) 文案与下标冲突时不点，避免跳到隔壁轮次。
     */
    function findRailTargetButton (turn, mapping, root) {
      const expected = railExpectedIndex(turn, mapping)
      const buttons = queryRailButtons(root)
      if (mapping?.confirmed === true) {
        for (const button of buttons) {
          if (railDataIndex(button) !== expected) continue
          const labelled = railLabelTurn(button)
          if (labelled > 0 && labelled !== turn) continue
          return button
        }
      }
      for (const button of buttons) {
        if (railLabelTurn(button) !== turn) continue
        if (mapping?.confirmed === true) {
          const index = railDataIndex(button)
          if (Number.isFinite(index) && index !== expected) continue
        }
        return button
      }
      return null
    }

    /** 用已挂载刻度的轮次判断该继续往哪个方向滚：1 向下，-1 向上，0 不确定。 */
    function railScrollDirection (turn, mapping, root) {
      let below = 0
      let above = 0
      for (const button of queryRailButtons(root)) {
        const labelled = railLabelTurn(button)
        const index = railDataIndex(button)
        const approx = labelled > 0
          ? labelled
          : (mapping?.confirmed === true && Number.isFinite(index) ? index - mapping.delta + 1 : 0)
        if (!(approx > 0)) continue
        if (approx < turn) below += 1
        else if (approx > turn) above += 1
      }
      if (below > 0 && above === 0) return 1
      if (above > 0 && below === 0) return -1
      return 0
    }

    /** 等一帧：优先 requestAnimationFrame（再补一个 tick），没有就退化成 setTimeout。 */
    async function nextFrame () {
      if (typeof window !== 'undefined' && window !== null && typeof window.requestAnimationFrame === 'function') {
        await new Promise(function (resolve) {
          let done = false
          const finish = function () {
            if (done) return
            done = true
            resolve()
          }
          try {
            window.requestAnimationFrame(function () { setTimeout(finish, 0) })
          } catch (error) { /* 忽略 */ }
          // 宿主可能节流 rAF（窗口不可见），给个兜底，别把跳转卡死。
          setTimeout(finish, 100)
        })
        return
      }
      await sleep(0)
    }

    /** 当前滚动容器里已加载的轮次行数（诊断用）。 */
    function countTurnRows (scroller) {
      if (scroller === null || scroller === undefined) return 0
      try { return scroller.querySelectorAll('[data-chat-turn]').length } catch (error) { return 0 }
    }

    /**
     * 找轨道锚点：优先挑带轮次文案的 data-index 刻度（避免误拿页面里其它
     * data-index 按钮），找不到再退回 document.querySelector('button[data-index]')。
     */
    function findRailAnchor () {
      if (typeof document === 'undefined' || document === null) return null
      try {
        for (const button of Array.from(document.querySelectorAll('button[data-index]'))) {
          if (railLabelTurn(button) > 0) return button
        }
      } catch (error) { /* 忽略 */ }
      try { return document.querySelector('button[data-index]') } catch (error) { return null }
    }

    /**
     * 点击会话右侧「轮次轨道」（TurnNavigator）上对应的刻度，
     * 让 Chat 一次性加载并定位到该轮——比逐页翻 scrollTop 快得多。
     *
     * DOM 契约（DSH 0.2.2-rc.5）：
     * - 刻度是 <button data-index={index} aria-label="跳转到第 N 轮 | 加载并跳转到第 N 轮">；
     * - 轨道是虚拟列表，只挂载可见刻度，所以要先估算位置滚过去再找；
     * - 刻度间距约 10px，index 通常 = turn - 1。
     *
     * @param {number} turn 1 起的轮次号
     * @param {{railTries?: number, railStepPx?: number, railSettleMs?: number, railRetryMs?: number}} [options]
     * @returns {Promise<boolean>} 是否点到了目标刻度
     */
    async function clickTurnRail (turn, options) {
      if (typeof document === 'undefined' || document === null) return false
      const targetTurn = Math.trunc(Number(turn))
      if (!Number.isFinite(targetTurn) || targetTurn <= 0) return false
      const settings = options !== null && typeof options === 'object' ? options : {}
      const tries = Number.isFinite(settings.railTries) ? settings.railTries : RAIL_SCROLL_TRIES
      const stepPx = Number.isFinite(settings.railStepPx) && settings.railStepPx > 0
        ? settings.railStepPx
        : RAIL_SCROLL_STEP_PX
      const settleMs = Number.isFinite(settings.railSettleMs) && settings.railSettleMs >= 0
        ? settings.railSettleMs
        : RAIL_SETTLE_MS
      const retryMs = Number.isFinite(settings.railRetryMs) && settings.railRetryMs >= 0
        ? settings.railRetryMs
        : RAIL_RETRY_MS
      // 新一轮跳转开始后，旧跳转不应再点刻度（会把新会话滚到别处）。
      const aborted = typeof settings.railAbort === 'function' ? settings.railAbort : null

      let anchor = null
      try { anchor = findRailAnchor() } catch (error) { anchor = null }
      if (anchor === null || anchor === undefined) {
        debugLog('rail: 未找到轮次轨道（没有 button[data-index]）', { turn: targetTurn })
        return false
      }

      const scroller = findRailScroller(anchor)
      const root = scroller === null ? document : scroller
      let mapping = railIndexMapping(root)
      let lookups = 0

      /** 在当前已挂载的刻度里找一次并点击。 */
      const tryClick = function () {
        if (aborted !== null && aborted()) return false
        lookups += 1
        const button = findRailTargetButton(targetTurn, mapping, root)
        if (button === null) return false
        let label = ''
        try { label = button.getAttribute('aria-label') ?? '' } catch (error) { label = '' }
        try {
          button.click()
        } catch (error) {
          debugLog('rail: click 抛异常', { turn: targetTurn, error: String(error) })
          return false
        }
        debugLog('rail: 点中刻度', {
          turn: targetTurn,
          label,
          index: railDataIndex(button),
          confirmed: mapping.confirmed === true,
          lookups,
        })
        return true
      }

      // 轨道窗口够高时所有刻度都挂着，先直接找一次，省掉无意义的滚动。
      if (tryClick()) return true

      if (scroller === null) {
        debugLog('rail: 刻度存在但没有可滚动祖先，放弃快路径', { turn: targetTurn, lookups })
        return false
      }

      // 估算位置：刻度约 10px 一个，把目标落在轨道视口中间。
      const expected = railExpectedIndex(targetTurn, mapping)
      const viewport = Number(scroller.clientHeight) > 0 ? Number(scroller.clientHeight) : 0
      let position = Math.max(0, expected * RAIL_TICK_PX - Math.round(viewport / 2))
      debugLog('rail: 估算位置', {
        turn: targetTurn,
        expectedIndex: expected,
        confirmed: mapping.confirmed === true,
        delta: mapping.confirmed === true ? mapping.delta : 0,
        scrollTop: position,
      })
      try { scroller.scrollTop = position } catch (error) { /* 忽略 */ }
      await nextFrame()
      if (settleMs > 0) await sleep(settleMs)
      mapping = railIndexMapping(root)
      if (tryClick()) return true

      // 估算有偏差时按 ±200px 微调，最多 6 次；方向能从已挂载刻度推断出来就按推断走。
      for (let attempt = 1; attempt <= tries; attempt += 1) {
        if (aborted !== null && aborted()) return false
        const direction = railScrollDirection(targetTurn, mapping, root)
        const signed = direction !== 0 ? direction : (attempt % 2 === 1 ? 1 : -1)
        const distance = direction !== 0 ? stepPx : stepPx * Math.ceil(attempt / 2)
        position = Math.max(0, position + signed * distance)
        try { scroller.scrollTop = position } catch (error) { /* 忽略 */ }
        await nextFrame()
        if (retryMs > 0) await sleep(retryMs)
        mapping = railIndexMapping(root)
        if (tryClick()) return true
      }

      debugLog('rail: 微调后仍未找到目标刻度', { turn: targetTurn, lookups, scrollTop: position })
      return false
    }

    /** 顶到顶部时点击宿主的「加载更早」按钮，作为自动分页之外的补强。 */
    function clickLoadEarlier () {
      if (typeof document === 'undefined' || document === null) return
      try {
        const pattern = /^(加载更早|载入更早|加载历史|Load earlier|Load older|Loading earlier|Loading older)/i
        const buttons = Array.from(document.querySelectorAll('button'))
        for (const button of buttons) {
          const text = (button.textContent ?? '').trim()
          if (!pattern.test(text)) continue
          if (button.disabled) return
          button.click()
          return
        }
      } catch (error) { /* 忽略 */ }
    }

    /** 上一次高亮的节点与计时器：连续跳转时先清掉旧的。 */
    let highlightedRow = null
    let highlightTimer = null

    /** 高亮目标节点 2 秒；同一轮/跨轮连续跳转都先清掉上一个。 */
    function flash (row) {
      try {
        if (highlightTimer !== null) {
          clearTimeout(highlightTimer)
          highlightTimer = null
        }
        if (highlightedRow !== null) {
          try { highlightedRow.classList.remove('dsj-jump-flash') } catch (error) { /* 忽略 */ }
        }
        highlightedRow = row
        row.classList.add('dsj-jump-flash')
        highlightTimer = setTimeout(function () {
          try { row.classList.remove('dsj-jump-flash') } catch (error) { /* 忽略 */ }
          if (highlightedRow === row) highlightedRow = null
          highlightTimer = null
        }, HIGHLIGHT_MS)
      } catch (error) { /* 忽略 */ }
    }

    /** 节点是否与滚动容器视口相交（没有几何 API 时按可见处理）。 */
    function isRowVisible (row, scroller) {
      try {
        if (typeof row.getBoundingClientRect !== 'function') return true
        if (typeof scroller.getBoundingClientRect !== 'function') return true
        const rowRect = row.getBoundingClientRect()
        const portRect = scroller.getBoundingClientRect()
        return rowRect.bottom > portRect.top + 1 && rowRect.top < portRect.bottom - 1
      } catch (error) {
        return true
      }
    }

    /**
     * 先居中对齐，再校验是否真的落入视口；不在则重试一次。
     * 仍不在视口时只警告，不判失败（目标已加载即算跳转成功）。
     */
    async function revealRow (row, scroller) {
      try {
        row.scrollIntoView({ block: 'center' })
      } catch (error) {
        try { row.scrollIntoView() } catch (ignored) { /* 忽略 */ }
      }
      await sleep(80)
      if (!isRowVisible(row, scroller)) {
        try {
          row.scrollIntoView({ block: 'center' })
        } catch (error) {
          try { row.scrollIntoView() } catch (ignored) { /* 忽略 */ }
        }
        await sleep(80)
      }
      if (!isRowVisible(row, scroller)) {
        console.warn('[dsh-search-jump] 目标节点已加载，但滚动后未确认落入视口。')
      }
      return true
    }

    /** 慢路径自适应轮询间隔：前 5 次 250ms，之后 400ms。 */
    function jumpIntervalFor (attempt) {
      return attempt < JUMP_FIRST_PHASE_TRIES ? JUMP_FIRST_INTERVAL_MS : JUMP_LATER_INTERVAL_MS
    }

    /**
     * 快路径：点完轨道刻度后等目标行出现（默认 100ms 轮询、最多 3s）。
     * @param {number} turn 目标轮次
     * @param {string} sessionId 目标会话；空串表示不校验会话
     * @param {object} settings 跳转参数（railTimeoutMs / railIntervalMs 可覆盖）
     * @param {number} generation 当前跳转代际
     * @returns {Promise<{row: (Element|null), scroller: (Element|null), elapsed: number}>}
     */
    async function waitRailTurn (turn, sessionId, settings, generation) {
      const railTimeoutMs = Number.isFinite(settings.railTimeoutMs) && settings.railTimeoutMs >= 0
        ? settings.railTimeoutMs
        : RAIL_POLL_TIMEOUT_MS
      const railIntervalMs = Number.isFinite(settings.railIntervalMs) && settings.railIntervalMs >= 0
        ? settings.railIntervalMs
        : RAIL_POLL_INTERVAL_MS
      const startedAt = Date.now()
      const deadline = startedAt + railTimeoutMs
      let polls = 0
      for (;;) {
        if (generation !== jumpGeneration) return { row: null, scroller: null, elapsed: Date.now() - startedAt }
        polls += 1
        const scroller = findScroller()
        let row = null
        if (scroller !== null && isTargetSession(scroller, sessionId)) {
          row = findTurnRow(scroller, turn, settings.hit)
        }
        debugLog('rail poll', {
          turn,
          poll: polls,
          scrollTop: scroller === null ? null : scroller.scrollTop,
          rowCount: countTurnRows(scroller),
          found: row !== null,
        })
        if (row !== null) return { row, scroller, elapsed: Date.now() - startedAt }
        const remain = deadline - Date.now()
        if (remain <= 0) break
        await sleep(Math.min(railIntervalMs, remain))
      }
      return { row: null, scroller: null, elapsed: Date.now() - startedAt }
    }

    /**
     * 跳到会话第 turn 轮。
     *
     * v0.6 起先走**快路径**：点会话右侧轮次轨道（TurnNavigator）里对应的刻度，
     * Chat 会一次性加载并定位到该轮；点不到（轨道没渲染 / 目标刻度没滚出来）
     * 时自动回退到 v0.5 的**慢路径**：反复把 scrollTop 置 0 触发历史分页，边翻边找。
     *
     * 依赖宿主 DOM 契约：
     * - 滚动容器 [data-conversation-scroll]
     * - 消息节点 [data-chat-turn="<轮次>"]
     * - 轨道刻度 button[data-index] + aria-label「跳转到第 N 轮 / 加载并跳转到第 N 轮」
     *
     * 慢路径：前 5 次间隔 250ms，之后 400ms，总超时 12 秒。失败只 console.warn。
     *
     * @param {number} turn 1 起的轮次号
     * @param {{sessionId?: string, timeoutMs?: number, intervalMs?: number, maxTries?: number,
     *   initialDelayMs?: number, railTimeoutMs?: number, railIntervalMs?: number}} [options]
     * @returns {Promise<boolean>} 是否成功滚动并高亮
     */
    async function jumpToTurn (turn, options) {
      const settings = options !== null && typeof options === 'object' ? options : {}
      if (typeof document === 'undefined' || document === null) return false
      const targetTurn = Number(turn)
      if (!Number.isFinite(targetTurn) || targetTurn <= 0) return false
      const targetSessionId = typeof settings.sessionId === 'string' ? settings.sessionId : ''

      const generation = ++jumpGeneration
      const startedAt = Date.now()
      lastJumpFailure = ''

      // 等 openSession 完成首屏切换，避免在旧会话 DOM 里误判。
      const initialDelayMs = Number.isFinite(settings.initialDelayMs) ? settings.initialDelayMs : JUMP_INITIAL_DELAY_MS
      await sleep(initialDelayMs)
      if (generation !== jumpGeneration) return false

      // —— 快路径：轮次轨道 ——
      let railClicked = false
      try {
        railClicked = await clickTurnRail(targetTurn, {
          ...settings,
          railAbort: function () { return generation !== jumpGeneration },
        })
      } catch (error) {
        debugLog('rail: 快路径异常，回退慢路径', String(error))
      }
      if (generation !== jumpGeneration) return false

      let railMiss = ''
      if (railClicked) {
        const wait = await waitRailTurn(targetTurn, targetSessionId, settings, generation)
        if (wait.row !== null) {
          await revealRow(wait.row, wait.scroller)
          flash(wait.row)
          logJumpDone('rail', targetTurn, startedAt)
          return true
        }
        const railTimeoutMs = Number.isFinite(settings.railTimeoutMs) ? settings.railTimeoutMs : RAIL_POLL_TIMEOUT_MS
        railMiss = '轨道点击后 ' + Math.max(1, Math.round(railTimeoutMs / 1000)) + 's 内目标轮未出现'
        debugLog('rail: 点击后目标轮未出现，回退逐页回溯', { turn: targetTurn, waitedMs: wait.elapsed })
      } else {
        debugLog('rail: 未找到轮次轨道，直接走慢路径', { turn: targetTurn })
      }

      // —— 慢路径：scrollTop 置 0 逐页回溯 ——
      const timeoutMs = Number.isFinite(settings.timeoutMs) ? settings.timeoutMs : JUMP_TIMEOUT_MS
      const maxTries = Number.isFinite(settings.maxTries) ? settings.maxTries : JUMP_MAX_TRIES
      const deadline = Date.now() + timeoutMs

      for (let attempt = 0; attempt < maxTries && Date.now() < deadline; attempt += 1) {
        if (generation !== jumpGeneration) return false

        const scroller = findScroller()
        debugLog('scroll attempt', {
          attempt,
          hasScroller: scroller !== null,
          sessionAttr: scroller === null
            ? null
            : (typeof scroller.closest === 'function'
                ? (scroller.closest('[data-conversation-session]')?.getAttribute?.('data-conversation-session') ?? null)
                : null),
          want: targetSessionId,
          scrollTop: scroller === null ? null : scroller.scrollTop,
          rowCount: countTurnRows(scroller),
        })
        if (scroller !== null && isTargetSession(scroller, targetSessionId)) {
          const row = findTurnRow(scroller, targetTurn, settings.hit)
          if (row !== null) {
            // 目标一出现就停止轮询：先滚动、校验，再高亮。
            await revealRow(row, scroller)
            flash(row)
            logJumpDone('scroll', targetTurn, startedAt)
            return true
          }

          if (settings.hit?.query) {
            const loadedRow = findTurnRow(scroller, targetTurn)
            if (loadedRow !== null) {
              await revealRow(loadedRow, scroller)
              if (generation !== jumpGeneration) return false
              lastJumpFailure = `已到第 ${targetTurn} 轮，但可见正文中未找到原词。可以展开该轮的折叠内容后重试。`
              return false
            }
          }

          // 顶到顶部，触发 Chat 的历史自动分页。
          try { scroller.scrollTop = 0 } catch (error) { /* 忽略 */ }
          if ((attempt + 1) % 3 === 0) clickLoadEarlier()
        }
        await sleep(Number.isFinite(settings.intervalMs) ? settings.intervalMs : jumpIntervalFor(attempt))
      }

      lastJumpFailure = (railMiss !== '' ? railMiss : '未找到轮次轨道') +
        '；翻到底仍未找到第 ' + targetTurn + ' 轮'
      console.warn(
        '[dsh-search-jump] 第 ' + targetTurn + ' 轮在 ' +
        Math.round((Date.now() - startedAt) / 1000) + 's 内没有加载出来（' + lastJumpFailure + '）；' +
        '可能命中已归档会话，或 DSH 的轮次轨道 / [data-chat-turn] 契约已变化。',
      )
      debugLog('jump failed', { turn: targetTurn, ms: Date.now() - startedAt, reason: lastJumpFailure })
      return false
    }

    /**
     * 跳转控制器：把「运行 → 成功 / 失败 → 重试」收成可测试的纯逻辑。
     * deps.getFailure / deps.clearFailure 可选：从 jumpToTurn 拿「卡在哪一步」的原因，
     * 让面板横幅能显示「未找到轮次轨道 / 轨道点击后未出现 / 翻到底仍未找到」。
     * @param {{jump: Function, openSession: Function, closePanel: Function, store: typeof jumpStore,
     *   getFailure?: Function, clearFailure?: Function}} deps
     */
    function createJumpController (deps) {
      const store = deps.store
      let lastHit = null

      /** 读宿主给的失败原因；没有就用兜底文案。 */
      function failureReason (fallback) {
        try {
          if (typeof deps.getFailure === 'function') {
            const reason = deps.getFailure()
            if (typeof reason === 'string' && reason !== '') return reason
          }
        } catch (error) { /* 忽略 */ }
        return fallback
      }

      /** 新一轮跳转前清掉上一次的失败原因。 */
      function clearReason () {
        try {
          if (typeof deps.clearFailure === 'function') deps.clearFailure()
        } catch (error) { /* 忽略 */ }
      }

      function markFailed (sessionId, turn, message, retries) {
        store.set({
          status: 'failed',
          sessionId,
          turn,
          message,
          retries: retries ?? 0,
        })
      }

      /** 执行一次跳转；turn<=0（标题命中）直接返回 false，不进入失败态。 */
      function run (hit, options) {
        const sessionId = typeof hit?.sessionId === 'string' ? hit.sessionId : ''
        const turn = Number(hit?.turn)
        if (sessionId === '' || !Number.isFinite(turn) || turn <= 0) return Promise.resolve(false)
        lastHit = hit
        clearReason()
        store.set({ status: 'running', sessionId, turn, message: '', retries: 0 })
        return Promise.resolve()
          .then(function () { return deps.jump(turn, { sessionId, hit, ...options }) })
          .then(function (ok) {
            if (ok) {
              store.set({ status: 'idle', message: '' })
            } else {
              markFailed(sessionId, turn, failureReason('跳转未完成：未找到轮次轨道，逐页回溯也没找到目标轮次'), 0)
            }
            return ok
          })
          .catch(function (error) {
            console.warn('[dsh-search-jump] 跳转异常：', error)
            markFailed(sessionId, turn, error instanceof Error ? error.message : String(error), 0)
            return false
          })
      }

      /** 重试上一次失败；会先重新打开目标会话。 */
      function retry () {
        const state = store.get()
        if (state.status !== 'failed' || state.sessionId === '' || !(state.turn > 0)) return false
        const retries = (state.retries ?? 0) + 1
        let opened = false
        try { opened = deps.openSession(state.sessionId) } catch (error) { opened = false }
        if (!opened) {
          markFailed(state.sessionId, state.turn, '目标会话已不可打开', retries)
          return false
        }
        clearReason()
        store.set({ status: 'running', message: '', retries })
        Promise.resolve()
          .then(function () { return deps.jump(state.turn, { sessionId: state.sessionId, hit: lastHit }) })
          .then(function (ok) {
            if (ok) store.set({ status: 'idle', message: '' })
            else {
              markFailed(
                state.sessionId,
                state.turn,
                '重试结果：' + failureReason('未找到轮次轨道 / 目标轮次未加载'),
                retries,
              )
            }
          })
          .catch(function (error) {
            console.warn('[dsh-search-jump] 重试跳转异常：', error)
            markFailed(state.sessionId, state.turn, error instanceof Error ? error.message : String(error), retries)
          })
        return true
      }

      return { run, retry }
    }

    /** shell.overlay 里的失败提示：可点击重试 / 关闭，不阻塞页面。 */
    function JumpNotice (props) {
      const state = useJumpState()
      if (state.status !== 'failed') return null
      return React.createElement('div', { className: 'dsj-toast', role: 'alert' },
        React.createElement('span', { className: 'dsj-toast-text' },
          '第 ' + state.turn + ' 轮定位提示：' + state.message),
        React.createElement('button', {
          type: 'button',
          className: 'dsj-retry-btn',
          onClick: function () { props.onRetry?.() },
        }, '重试'),
        React.createElement('button', {
          type: 'button',
          className: 'dsj-retry-btn',
          onClick: function () { props.onDismiss?.() },
        }, '关闭'),
      )
    }

    /* -------------------------------------------------------------- 插件入口 */

    /** 关闭全局面板，回到会话视图。layout 服务缺失时静默。 */
    function makeClosePanel (ctx) {
      return function closePanel () {
        try {
          const layout = ctx.get('layout')
          if (layout !== null && typeof layout === 'object' && typeof layout.selectPanel === 'function') {
            layout.selectPanel(null)
          }
        } catch (error) {
          console.warn('[dsh-search-jump] 关闭搜索面板失败：', error)
        }
      }
    }

    /** 打开会话：优先 uiWorkspace.openSession，回退 sessions.open。 */
    function makeOpenSession (ctx) {
      return function openSession (sessionId) {
        try {
          const workspace = ctx.get('uiWorkspace')
          if (workspace !== null && typeof workspace === 'object' && typeof workspace.openSession === 'function') {
            workspace.openSession(sessionId)
            return true
          }
        } catch (error) {
          console.warn('[dsh-search-jump] uiWorkspace.openSession 失败：', error)
        }
        try {
          const sessions = ctx.get('sessions')
          if (sessions !== null && typeof sessions === 'object' && typeof sessions.open === 'function') {
            sessions.open(sessionId)
            return true
          }
        } catch (error) {
          console.warn('[dsh-search-jump] sessions.open 失败：', error)
        }
        console.warn('[dsh-search-jump] 找不到可用的会话导航服务（uiWorkspace.openSession / sessions.open）。')
        return false
      }
    }

    /**
     * 客户端插件主体。
     * @param {import('@deepseek-ai/cordis').Context} ctx
     */
    function apply (ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined || slots === null || typeof slots.inject !== 'function') {
        console.warn('[dsh-search-jump] 缺少 slots 服务，侧栏与主面板都无法注册。')
        return
      }

      try {
        ctx.effect(function () { return injectStyles() }, 'dsh-search-jump: styles')
      } catch (error) {
        console.warn('[dsh-search-jump] 注入样式 effect 失败：', error)
      }

      const closePanel = makeClosePanel(ctx)
      const openSession = makeOpenSession(ctx)
      const jumpController = createJumpController({
        jump: jumpToTurn,
        openSession,
        closePanel,
        store: jumpStore,
        getFailure: function () { return lastJumpFailure },
        clearFailure: function () { lastJumpFailure = '' },
      })

      /** 点结果：关面板 → 开会话 → 跳到轮次；标题命中只打开会话。 */
      const openHit = function (hit) {
        if (hit === null || typeof hit !== 'object') return
        const sessionId = typeof hit.sessionId === 'string' ? hit.sessionId : ''
        if (sessionId === '') return
        // openSession 自己会替换主视图引用；先关面板会触发一次导航，
        // 可能把随后的会话打开当成「晚到的提交」取消掉，所以顺序必须是先开会话。
        const opened = openSession(sessionId)
        if (!opened) {
          try { closePanel() } catch (error) { /* ignore */ }
          return
        }
        const turn = Number(hit.turn)
        if (Number.isFinite(turn) && turn > 0) {
          jumpController.run(hit)
        } else {
          jumpStore.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0 })
        }
      }

      try {
        ctx.effect(function () {
          let rowOff
          let pageOff
          let noticeOff
          try {
            rowOff = slots.inject('sidebar.panellist', function () {
              return slots.register({
                name: 'sidebar.panellist',
                id: PLUGIN_ID,
                order: 7,
                label: '搜索跳转',
              }, function () { return React.createElement(SearchIcon, null) })
            }, 'dsh-search-jump: sidebar row')
          } catch (error) {
            console.warn('[dsh-search-jump] 注册侧栏行失败：', error)
          }
          try {
            pageOff = slots.inject('main', function () {
              return slots.register({
                name: 'main',
                key: PLUGIN_ID,
              }, function () {
                return React.createElement(SearchPage, {
                  onClose: closePanel,
                  onOpenHit: openHit,
                  onRetryJump: jumpController.retry,
                })
              })
            }, 'dsh-search-jump: main page')
          } catch (error) {
            console.warn('[dsh-search-jump] 注册主面板失败：', error)
          }
          try {
            noticeOff = slots.inject('shell.overlay', function () {
              return slots.register({
                name: 'shell.overlay',
                id: PLUGIN_ID,
                order: 100,
                label: '搜索跳转提示',
              }, function () {
                return React.createElement(JumpNotice, {
                  onRetry: jumpController.retry,
                  onDismiss: function () {
                    jumpStore.set({ status: 'idle', message: '' })
                  },
                })
              })
            }, 'dsh-search-jump: jump notice')
          } catch (error) {
            console.warn('[dsh-search-jump] 注册跳转提示失败：', error)
          }
          return function () {
            try { if (typeof noticeOff === 'function') noticeOff() } catch (error) { /* 忽略 */ }
            try { if (typeof pageOff === 'function') pageOff() } catch (error) { /* 忽略 */ }
            try { if (typeof rowOff === 'function') rowOff() } catch (error) { /* 忽略 */ }
          }
        }, 'dsh-search-jump: slots')
      } catch (error) {
        console.warn('[dsh-search-jump] 注册 slots effect 失败：', error)
      }
    }

    return {
      name: PLUGIN_ID,
      // slots 用于注册 UI；uiWorkspace 用于点击结果打开会话。
      inject: ['slots', 'uiWorkspace'],
      apply: apply,
      // 仅给 scripts/check.mjs 做算法冒烟，不参与 DSH 生命周期。
      __test: {
        jumpToTurn: jumpToTurn,
        clickTurnRail: clickTurnRail,
        findRailScroller: findRailScroller,
        railLabelTurn: railLabelTurn,
        waitRailTurn: waitRailTurn,
        lastJumpFailure: function () { return lastJumpFailure },
        railConfig: {
          tickPx: RAIL_TICK_PX,
          scrollTries: RAIL_SCROLL_TRIES,
          scrollStepPx: RAIL_SCROLL_STEP_PX,
          pollTimeoutMs: RAIL_POLL_TIMEOUT_MS,
          pollIntervalMs: RAIL_POLL_INTERVAL_MS,
        },
        findTurnRow: findTurnRow,
        isTargetSession: isTargetSession,
        jumpIntervalFor: jumpIntervalFor,
        flash: flash,
        jumpStore: jumpStore,
        createJumpController: createJumpController,
        JumpNotice: JumpNotice,
        groupsFromResponse: groupsFromResponse,
        scopeOptions: SCOPE_OPTIONS,
        SearchPage: SearchPage,
        mergeGroups: mergeGroups,
        autoContinuePlan: autoContinuePlan,
        createRequestTracker: createRequestTracker,
        pageSize: PAGE_SIZE,
        perSession: PER_SESSION,
      },
    }
  },
})
