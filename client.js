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
    // 点了「加载并跳转到第 N 轮」之后，再给这一轮本身一点耐心（长会话加载慢）。
    const RAIL_LANDED_WAIT_MS = 1200
    // 打开会话后等它真的切过来（轮数越多首屏越慢，固定 120ms 不够）。
    const JUMP_SESSION_WAIT_MS = 2500
    // 落点确认（整段闪烁 + 命中句高亮）的默认持续时间。
    // 长会话可能几秒才跳到位，2 秒太短、6 秒也还是嫌短：现在 15 秒起，
    // 跳得慢还会再加（最多 +10s = 25s），期间由 watchdog 防止被重渲染吃掉。
    const HIGHLIGHT_MS = 15000
    const HIGHLIGHT_MAX_BONUS_MS = 10000
    // 跳转超过这个时间还没结束，才在底部显示「正在定位」——避免每次点击都闪一下。
    const NOTICE_DELAY_MS = 350
    // 精确落点：命中文本停在视口上方约 38% 处（不在正中，长段落也能看清上下文）。
    const REVEAL_ANCHOR_RATIO = 0.38
    // 落点稳定判定：连续两次测量位移不超过 2px 才算稳定。
    const REVEAL_STABLE_PX = 2
    // 稳定化预算与轮询间隔：等宿主把懒加载内容长完，最多 900ms。
    const REVEAL_SETTLE_MS = 900
    const REVEAL_SETTLE_POLL_MS = 90
    // 用命中片段（snippet）锁定「那一处」命中时，前后各取多少字做比对。
    const CONTEXT_CHARS = 60
    // 上下文吻合到这个程度就算「找到了同一处」，不再怀疑轮次编号。
    const STRONG_CONTEXT_SCORE = 8
    // 轮次编号可能因编辑/重写漂移：在目标轮前后各这么多轮里找更吻合的那一处。
    const NEIGHBOUR_TURNS = 2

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
      // 闪动重复 5 次（约 8s），描边一直留到计时器撤掉（15s 起步）；长跳转也能看到。
      '.dsj-jump-flash{animation:dsj-jump-flash 1.6s ease-out 5;outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:2px;border-radius:10px}',
      '@keyframes dsj-jump-flash{0%{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}60%{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 10%,transparent)}100%{background:transparent}}',
      '.dsj-toast[data-kind="running"]{border-color:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 35%,transparent)}',
      '.dsj-toast[data-kind="partial"]{border-color:color-mix(in srgb,#d9a441 55%,transparent)}',
      // 命中那一句的文字高亮走 CSS Custom Highlight API：只给 Range 上色，不动宿主 DOM。
      '::highlight(dsj-match){background:rgba(242,201,76,.55);color:inherit}',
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
     * 命中的「可见位置」键：会话 + 轮次 + 角色 + 命中片段。
     *
     * 事件日志里同一条可见内容可能对应多个事件（编辑/重写后的新旧投影、重复索引），
     * 只按 eventSeq 去重会留下看起来一模一样的行 —— 用户看到的「重复」就是这类。
     */
    function contentKey (hit) {
      const snippet = normalizePassageText(hit?.snippet)
      // 没有片段可比的条目（比如测试替身 / 老响应）不做内容去重，交给事件键。
      if (snippet === '') return ''
      const sessionId = String(hit?.sessionId ?? '')
      // 会话身份缺失时也不做内容去重：去重只在**同一个会话**内成立，
      // 同一对话的多个版本分支（各有自己的 sessionId）必须各自保留。
      if (sessionId === '') return ''
      const turn = Number.isFinite(hit?.turn) ? hit.turn : 0
      return [
        sessionId,
        String(turn),
        String(hit?.role ?? ''),
        snippet,
      ].join('\u0000')
    }

    /** 按可见位置去重，保留最先到达的一条。 */
    function dedupeHits (list) {
      const out = []
      const seen = new Set()
      for (const hit of Array.isArray(list) ? list : []) {
        if (hit === null || typeof hit !== 'object') continue
        const key = contentKey(hit)
        if (key !== '') {
          if (seen.has(key)) continue
          seen.add(key)
        }
        out.push(hit)
      }
      return out
    }

    /** 分组去重：组内按可见位置去重，去空组。 */
    function dedupeGroups (groups) {
      const out = []
      for (const group of Array.isArray(groups) ? groups : []) {
        if (group === null || typeof group !== 'object') continue
        const hits = dedupeHits(group.hits)
        if (hits.length === 0) continue
        out.push({ ...group, hits })
      }
      return out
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
      const seenPlace = new Set(out.map(contentKey).filter(function (key) { return key !== '' }))
      for (const hit of Array.isArray(incoming) ? incoming : []) {
        if (hit === null || typeof hit !== 'object') continue
        const key = String(hit.sessionId) + ':' + String(hit.eventSeq) + ':' + String(hit.role)
        if (seen.has(key)) continue
        const place = contentKey(hit)
        if (place !== '' && seenPlace.has(place)) continue
        seen.add(key)
        if (place !== '') seenPlace.add(place)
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
        const seenPlace = new Set(target.hits.map(contentKey).filter(function (key) { return key !== '' }))
        for (const hit of Array.isArray(group.hits) ? group.hits : []) {
          const key = String(hit.eventSeq) + ':' + String(hit.role)
          if (seen.has(key)) continue
          const place = contentKey(hit)
          if (place !== '' && seenPlace.has(place)) continue
          seen.add(key)
          if (place !== '') seenPlace.add(place)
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
          const incoming = dedupeHits(hitsFromResponse(body))
          setFlatHits(function (previous) { return replace ? incoming : appendHits(previous, incoming) })
          if (replace) setGroups([])
          if (Number.isFinite(body?.totalHits)) setTotalAvailable(body.totalHits)
          if (Number.isFinite(body?.scannedSessions)) setScannedSessions(body.scannedSessions)
          if (body?.truncated === true) setTruncated(true)
          else if (replace) setTruncated(false)
          return incoming.length
        }
        const incoming = dedupeGroups(groupsFromResponse(body))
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
      }, [query, scope, view, withArchived, loadFirstPage])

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
      } else if (status === 'done' && totalHits > 0) {
        // 时间线视图没有 groups，必须按命中数判断，否则永远显示不出「没有更多了」。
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
    /** 这次是「到了那一轮但没停到那一句」，还是「根本没到」——提示文案据此区分。 */
    let lastJumpPartial = false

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

    /** 从命中片段里切出「命中前的上下文」和「命中后的上下文」，用于锁定同一处。 */
    function snippetContext (snippet, needle) {
      const text = normalizePassageText(snippet)
      if (needle === '' || text === '') return null
      const at = text.indexOf(needle)
      if (at === -1) return null
      return {
        // 两侧各自归一化：不然片段里的换行/首尾空格会让公共前后缀对不上。
        before: normalizePassageText(text.slice(Math.max(0, at - CONTEXT_CHARS), at)),
        after: normalizePassageText(text.slice(at + needle.length, at + needle.length + CONTEXT_CHARS)),
      }
    }

    /** 两段文本末尾的公共长度。 */
    function commonSuffixLength (left, right) {
      let size = 0
      while (size < left.length && size < right.length && left[left.length - 1 - size] === right[right.length - 1 - size]) {
        size += 1
      }
      return size
    }

    /** 两段文本开头的公共长度。 */
    function commonPrefixLength (left, right) {
      let size = 0
      while (size < left.length && size < right.length && left[size] === right[size]) size += 1
      return size
    }

    /** 一处命中的吻合度：前文尾部的公共长度 + 后文头部的公共长度。 */
    function occurrenceScore (beforeText, afterText, context) {
      if (context === null || context === undefined) return 0
      return commonSuffixLength(normalizePassageText(beforeText), context.before) +
        commonPrefixLength(normalizePassageText(afterText), context.after)
    }

    /**
     * 在元素里找**与片段上下文最吻合**的那一处命中（而不是第一处）。
     *
     * 同一个关键词在一个段落里可能出现多次、在同一轮里可能出现在多个段落：
     * 只挑第一处就会「跳到同一会话里另一个含相同关键字的地方」。
     * @returns {{range: Range, score: number}|null}
     */
    function bestMatchIn (element, needle, context) {
      if (element === null || element === undefined) return null
      if (typeof needle !== 'string' || needle === '') return null
      if (typeof document === 'undefined' || document === null) return null
      if (typeof document.createTreeWalker !== 'function' || typeof document.createRange !== 'function') return null
      let walker = null
      try { walker = document.createTreeWalker(element, 4 /* SHOW_TEXT */) } catch (error) { return null }
      const lower = needle.toLowerCase()
      let node = null
      try { node = walker.nextNode() } catch (error) { return null }
      let best = null
      while (node !== null) {
        const text = typeof node.nodeValue === 'string' ? node.nodeValue : ''
        // 少数语言小写化会改变长度（如 İ → i̇），那时偏移量对不上，退回区分大小写。
        const folded = text.toLowerCase()
        const haystack = folded.length === text.length ? folded : text
        const query = folded.length === text.length ? lower : needle
        let at = haystack.indexOf(query)
        while (at !== -1) {
          const score = context === null
            ? 0
            : occurrenceScore(
                text.slice(Math.max(0, at - CONTEXT_CHARS), at),
                text.slice(at + needle.length, at + needle.length + CONTEXT_CHARS),
                context,
              )
          if (best === null || score > best.score) {
            try {
              const range = document.createRange()
              range.setStart(node, at)
              range.setEnd(node, at + needle.length)
              best = { range, score }
            } catch (error) { /* 忽略 */ }
          }
          at = haystack.indexOf(query, at + 1)
        }
        try { node = walker.nextNode() } catch (error) { node = null }
      }
      return best
    }

    /** 在已渲染正文中定位，容忍换行和全半角差异，并用片段上下文挑最吻合的段落。 */
    function matchingPassage (row, hit) {
      const needle = normalizePassageText(hit?.query)
      if (!needle) return row
      const kind = row.getAttribute?.('data-chat-flow-kind')
      if (['assistant', 'user', 'tool'].includes(kind) && hit.role && kind !== hit.role &&
        !(kind === 'tool' && hit.role.startsWith('tool/'))) return null

      const parts = String(hit.snippet ?? '').split(/…|\.\.\./).map(normalizePassageText)
        .filter(part => part.includes(needle))
      const context = snippetContext(hit?.snippet, needle)
      const candidates = Array.from(row.querySelectorAll?.('p,li,pre,td,blockquote,h1,h2,h3,h4') ?? [])
        .filter(element => element.getClientRects().length > 0)
        .map(element => ({ element, text: normalizePassageText(element.innerText) }))
        .filter(candidate => candidate.text.includes(needle))
      // 有片段上下文时按吻合度挑；没有 TreeWalker 或没有上下文时退回「第一个含原词的候选」。
      let best = null
      if (context !== null) {
        for (const candidate of candidates) {
          const found = bestMatchIn(candidate.element, needle, context)
          if (found === null) continue
          if (best === null || found.score > best.score) best = { element: candidate.element, score: found.score }
        }
      }
      if (best !== null) return best.element
      return candidates.find(candidate => parts.some(part => candidate.text.includes(part)))?.element
        ?? candidates[0]?.element
        ?? (normalizePassageText(row.innerText).includes(needle) ? row : null)
    }

    /** 某一轮里已渲染（未隐藏、有几何）的行。 */
    function turnRows (scroller, turn) {
      if (scroller === null || scroller === undefined) return []
      let rows
      try {
        rows = scroller.querySelectorAll('[data-chat-turn="' + String(turn) + '"]')
      } catch (error) { return [] }
      const out = []
      for (const row of rows) {
        if (typeof row.hasAttribute === 'function' && row.hasAttribute('hidden')) continue
        try {
          if (typeof row.getClientRects === 'function' && row.getClientRects().length === 0) continue
        } catch (error) { /* 忽略 */ }
        out.push(row)
      }
      return out
    }

    /** 一处命中与片段上下文的吻合度（没有片段 / 没有 TreeWalker 时返回 0）。 */
    function passageScore (passage, hit) {
      if (passage === null || passage === undefined) return -1
      const needle = normalizePassageText(hit?.query)
      if (needle === '') return 0
      const context = snippetContext(String(hit?.snippet ?? ''), needle)
      if (context === null) return 0
      const found = bestMatchIn(passage, needle, context)
      return found === null ? 0 : found.score
    }

    /**
     * 展开这一轮里被折叠的过程分组。
     *
     * DSH 把「已完成，用时 …」这类过程收成可折叠分组，更早的 assistant 事件就藏在里面：
     * 它们的段落没有几何，永远匹配不到，于是会闪到同一轮里**后面**那段同样含关键词的
     * 可见内容上 —— 也就是「跳到同一会话另一个地方」的真凶。
     *
     * DOM 契约（0.3.0-rc.1）：
     * - 过程分组行带 `data-chat-turn` + `data-step-process`，展开时多一个 `data-group-expanded-mode`；
     * - 组头/开关是带 `aria-expanded` 的 button，折叠时 `aria-expanded="false"`；
     * - 轮次过程节点另有 `data-turn-process="<turn>"`。
     * @returns {number} 实际点开的折叠头数量
     */
    function expandCollapsedTurn (turn) {
      if (typeof document === 'undefined' || document === null) return 0
      const scroller = findScroller()
      if (scroller === null) return 0
      const targets = []
      const push = function (button) {
        if (button === null || button === undefined) return
        if (targets.indexOf(button) !== -1) return
        targets.push(button)
      }
      const selector = '[data-chat-turn="' + String(turn) + '"]'
      try {
        for (const button of Array.from(scroller.querySelectorAll('button[data-turn-process="' + String(turn) + '"]'))) {
          if (button.getAttribute?.('aria-expanded') === 'false') push(button)
        }
      } catch (error) { /* 忽略 */ }
      for (const groupSelector of [selector + '[data-step-process]', selector + ' [data-step-process]']) {
        let groups = []
        try { groups = Array.from(scroller.querySelectorAll(groupSelector)) } catch (error) { groups = [] }
        for (const group of groups) {
          // 已经展开的不动
          if (group.getAttribute?.('data-group-expanded-mode') !== null) continue
          const header = group.querySelector?.('button[aria-expanded="false"]')
          if (header !== null && header !== undefined) push(header)
        }
      }
      let clicked = 0
      for (const button of targets) {
        try {
          if (button.disabled === true) continue
          button.click()
          clicked += 1
        } catch (error) { /* 忽略 */ }
      }
      if (clicked > 0) debugLog('jump: 展开折叠的过程分组', { turn, clicked })
      return clicked
    }

    /** 该轮已渲染的行里，与命中吻合的那一处。 */
    function passageInTurn (scroller, turn, hit) {
      // 同一轮可能有多个 assistant 事件（每个都是一个 flow 行）：取吻合度最高的那个，
      // 而不是 DOM 里第一个含关键词的 —— 否则会落到同轮的另一条消息上。
      let best = null
      for (const row of turnRows(scroller, turn)) {
        const passage = matchingPassage(row, hit)
        if (passage === null) continue
        const score = passageScore(passage, hit)
        if (best === null || score > best.score) best = { passage, score }
      }
      return best === null ? null : best.passage
    }

    /**
     * 定位命中所在的那一处。
     *
     * 先用轮次找，再用命中片段（snippet）的上下文校验：对得上就认这一轮；
     * 对不上说明轮次编号可能因编辑 / 重写漂移（DSH 里 branch 会让编号变化），
     * 于是在前后 NEIGHBOUR_TURNS 轮里找上下文明显更吻合的那一处 —— 这就是
     * 「跳到同一会话里另一个含相同关键字的地方」的修法。
     */
    function findTurnRow (scroller, turn, hit) {
      if (scroller === null) return null
      const passage = passageInTurn(scroller, turn, hit)
      if (passage === null) return null
      const needle = normalizePassageText(hit?.query)
      if (needle === '') return passage
      const context = snippetContext(hit?.snippet, needle)
      if (context === null) return passage
      const exact = bestMatchIn(passage, needle, context)
      const exactScore = exact === null ? 0 : exact.score
      // 目标轮里只要有一点点上下文吻合，就认为轮次没错（片段与 DOM 的差异很常见，
      // 别因为分数不高就跑去邻轮，那反而会「跳到另一个地方」）。
      if (exactScore > 0) return passage
      let better = null
      for (let delta = 1; delta <= NEIGHBOUR_TURNS; delta += 1) {
        for (const candidateTurn of [turn - delta, turn + delta]) {
          if (!(candidateTurn > 0)) continue
          const candidate = passageInTurn(scroller, candidateTurn, hit)
          if (candidate === null) continue
          const found = bestMatchIn(candidate, needle, context)
          const score = found === null ? 0 : found.score
          if (better === null || score > better.score) better = { element: candidate, score, turn: candidateTurn }
        }
      }
      if (better !== null && better.score >= STRONG_CONTEXT_SCORE) {
        debugLog('jump: 命中与轮次编号不一致，落到相邻轮', {
          want: turn,
          got: better.turn,
          exactScore,
          betterScore: better.score,
        })
        return better.element
      }
      return passage
    }

    /**
     * 找命中的那一处，必要时先展开折叠内容。
     *
     * 同一轮里更早的 assistant 事件会被收进「已完成，用时 …」的折叠过程分组；
     * 它们的段落没有几何、永远匹配不到，于是会落到同一轮后面那段可见的、同样
     * 含关键词的内容上。所以「吻合度很弱」或「什么都没找到」时，先展开这一轮的
     * 折叠分组再找一次。
     *
     * @returns {Promise<Element|null>} 命中的段落（找不到返回 null）
     */
    async function locatePassage (scroller, turn, hit, generation) {
      const current = findTurnRow(scroller, turn, hit)
      const score = passageScore(current, hit)
      const needle = normalizePassageText(hit?.query)
      const context = needle === '' ? null : snippetContext(String(hit?.snippet ?? ''), needle)
      // 找到了而且吻合：直接用。
      if (current !== null && (context === null || score >= STRONG_CONTEXT_SCORE)) return current
      // 什么都没找到、或者对不上：折叠里可能才是目标。
      if (expandCollapsedTurn(turn) === 0) return current
      await sleep(140)
      if (typeof generation === 'number' && generation !== jumpGeneration) return current
      const next = findTurnRow(findScroller() ?? scroller, turn, hit)
      if (next === null) return current
      return passageScore(next, hit) > score ? next : current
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

    /** 轨道刻度是否属于目标会话（找不到会话根节点时不阻塞，保持向后兼容）。 */
    function railBelongsToSession (anchor, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return true
      try {
        const root = typeof anchor?.closest === 'function' ? anchor.closest('[data-conversation-session]') : null
        if (root === null || root === undefined) return true
        return root.getAttribute('data-conversation-session') === sessionId
      } catch (error) {
        return true
      }
    }

    /**
     * 等目标会话挂到滚动容器上：轮数多的会话首屏慢，固定睡 120ms 会
     * 在旧会话的 DOM 里点轨道（点错会话，或者点击被宿主的导航覆盖掉）。
     * @param {string} sessionId 目标会话；空串直接按 initialDelayMs 睡一下返回 true
     * @param {number} initialDelayMs 先睡多久再开始轮询
     * @param {number} timeoutMs 最多等多久
     * @returns {Promise<boolean>} 是否等到了目标会话（超时返回 false，调用方可以继续尝试）
     */
    async function waitForTargetSession (sessionId, initialDelayMs, timeoutMs) {
      if (typeof sessionId !== 'string' || sessionId === '') {
        await sleep(initialDelayMs)
        return true
      }
      if (initialDelayMs > 0) await sleep(initialDelayMs)
      const deadline = Date.now() + Math.max(0, timeoutMs)
      for (;;) {
        const scroller = findScroller()
        if (scroller !== null && isTargetSession(scroller, sessionId)) return true
        if (Date.now() >= deadline) return false
        await sleep(60)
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
     * 估算刻度真实间距：用两个已挂载刻度的 offsetTop 差 / data-index 差算出。
     *
     * 长会话里轨道被压缩，间距远小于 10px；按固定 10px 估算会把目标算到轨道外面，
     * 微调也够不回来（这就是「轮数多的时候跳不过去」的直接原因之一）。
     * @returns {{pitch: number, base: (number|null)}} pitch 为每个 index 的像素高度，
     *   base 为 index=0 的估算 offsetTop（无法采样时 base 为 null，调用方按 0 处理）
     */
    function railTickGeometry (root) {
      const samples = []
      for (const button of queryRailButtons(root)) {
        const index = railDataIndex(button)
        if (!Number.isFinite(index)) continue
        const top = button === null || button === undefined ? Number.NaN : Number(button.offsetTop)
        if (!Number.isFinite(top)) continue
        samples.push({ index, top })
      }
      if (samples.length < 2) return { pitch: RAIL_TICK_PX, base: null }
      samples.sort(function (left, right) { return left.index - right.index })
      for (let i = 1; i < samples.length; i += 1) {
        const deltaIndex = samples[i].index - samples[i - 1].index
        const deltaTop = samples[i].top - samples[i - 1].top
        if (!(deltaIndex > 0) || !(deltaTop > 0)) continue
        const pitch = deltaTop / deltaIndex
        return { pitch, base: samples[i].top - samples[i].index * pitch }
      }
      return { pitch: RAIL_TICK_PX, base: null }
    }

    /**
     * 找轨道锚点：优先挑「属于目标会话」且带轮次文案的 data-index 刻度。
     *
     * 换会话时旧会话的轨道可能还挂着（轮数越多，切得越慢），以前会直接点它，
     * 于是出现「打开了会话但没跳到对应轮」。
     * @param {string} [sessionId] 目标会话；空串表示不挑会话
     */
    function findRailAnchor (sessionId) {
      if (typeof document === 'undefined' || document === null) return null
      const candidates = []
      try {
        for (const button of Array.from(document.querySelectorAll('button[data-index]'))) candidates.push(button)
      } catch (error) { /* 忽略 */ }
      if (candidates.length === 0) {
        // 有些宿主（以及测试替身）只实现了 querySelector。
        try {
          const single = document.querySelector('button[data-index]')
          if (single !== null && single !== undefined) candidates.push(single)
        } catch (error) { /* 忽略 */ }
      }
      if (candidates.length === 0) return null
      for (const button of candidates) {
        if (railBelongsToSession(button, sessionId) && railLabelTurn(button) > 0) return button
      }
      for (const button of candidates) {
        if (railBelongsToSession(button, sessionId)) return button
      }
      return null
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
      const sessionId = typeof settings.sessionId === 'string' ? settings.sessionId : ''

      let anchor = null
      try { anchor = findRailAnchor(sessionId) } catch (error) { anchor = null }
      if (anchor === null || anchor === undefined) {
        debugLog('rail: 未找到可用轮次轨道（没有 button[data-index]，或轨道属于其它会话）', {
          turn: targetTurn,
          sessionId,
        })
        return false
      }

      const scroller = findRailScroller(anchor)
      const root = scroller === null ? document : scroller
      let mapping = railIndexMapping(root)
      let lookups = 0

      /** 在当前已挂载的刻度里找一次并点击。 */
      const tryClick = function () {
        if (aborted !== null && aborted()) return false
        // 轨道可能在微调过程中被宿主换掉；点之前再确认一次会话，避免点错会话。
        if (!railBelongsToSession(anchor, sessionId)) return false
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

      // 估算位置：优先用实测刻度间距（长会话里轨道会被压缩），把目标落在轨道视口中间。
      const geometry = railTickGeometry(root)
      const pitch = Number.isFinite(geometry.pitch) && geometry.pitch > 0 ? geometry.pitch : RAIL_TICK_PX
      const base = geometry.base === null || !Number.isFinite(geometry.base) ? 0 : geometry.base
      const expected = railExpectedIndex(targetTurn, mapping)
      const viewport = Number(scroller.clientHeight) > 0 ? Number(scroller.clientHeight) : 0
      let position = Math.max(0, base + expected * pitch - Math.round(viewport / 2))
      debugLog('rail: 估算位置', {
        turn: targetTurn,
        expectedIndex: expected,
        confirmed: mapping.confirmed === true,
        delta: mapping.confirmed === true ? mapping.delta : 0,
        pitch,
        base: geometry.base,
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
    /** 落点高亮的上下文（跨 tick 复用）：节点被宿主重渲染换掉时靠它重新挂上。 */
    let flashState = null
    /** watchdog 间隔：只保证「高亮还在」，不重新落点。 */
    const FLASH_WATCHDOG_MS = 600

    /**
     * 落点确认留多久：跳得越慢留得越久。
     *
     * 长会话常常要几秒才到位，固定时长会在「还在等」的时候就已经闪完了，
     * 用户会以为没跳到。所以按耗时补偿，最多再多留 10 秒（= 最长 25 秒）。
     */
    function highlightHoldFor (startedAt) {
      const elapsed = Number.isFinite(startedAt) ? Date.now() - startedAt : 0
      return HIGHLIGHT_MS + Math.min(HIGHLIGHT_MAX_BONUS_MS, Math.max(0, elapsed - 1000))
    }

    /** 命中文字的高亮名（对应 STYLES 里的 ::highlight(dsj-match)）。 */
    const MATCH_HIGHLIGHT_NAME = 'dsj-match'
    /** 现在是否挂着命中文字高亮。 */
    let matchedHighlight = false

    /** 是否支持 CSS Custom Highlight API（Chromium 105+ / Electron 24+）。 */
    function supportsHighlights () {
      try {
        return typeof CSS !== 'undefined' && CSS !== null && CSS.highlights !== undefined &&
          typeof Highlight === 'function'
      } catch (error) { return false }
    }

    /**
     * 把命中的那一句高亮出来。
     *
     * 用 CSS Custom Highlight API：只登记一个 Range 和一条 ::highlight() 规则，
     * **不插节点、不改文字**，所以宿主 React 重渲染不会打架，也不需要撤销 DOM。
     * 不支持的环境（老 Chromium / 测试沙箱）静默跳过，整段闪烁照旧。
     */
    function markMatched (range) {
      if (range === null || range === undefined) return false
      if (!supportsHighlights()) return false
      try {
        CSS.highlights.set(MATCH_HIGHLIGHT_NAME, new Highlight(range))
        matchedHighlight = true
        return true
      } catch (error) { return false }
    }

    /** 撤掉命中文字高亮（幂等；没有挂过就什么都不做）。 */
    function clearMatched () {
      if (!matchedHighlight) return
      matchedHighlight = false
      try { CSS.highlights.delete(MATCH_HIGHLIGHT_NAME) } catch (error) { /* 忽略 */ }
    }

    /** 收掉落点高亮（类、文字高亮、watchdog），并清空上下文。 */
    function stopFlash () {
      if (highlightTimer !== null) {
        clearInterval(highlightTimer)
        highlightTimer = null
      }
      if (highlightedRow !== null) {
        try { highlightedRow.classList.remove('dsj-jump-flash') } catch (error) { /* 忽略 */ }
      }
      highlightedRow = null
      flashState = null
      clearMatched()
    }

    /**
     * 重新把落点高亮挂到当前 DOM 上。
     *
     * 宿主的 React 会重渲染（懒加载、展开折叠分组、流式结束都会换节点）：
     * 原来那个节点一旦被换掉，class 和 Range 就都没了 —— 用户看到的就是
     * 「闪了两下就不闪了」。所以 watchdog 每 600ms 校验一次，必要时重新找回落点。
     * @returns {boolean} 这一次是否确认高亮还在
     */
    function reapplyFlash () {
      const state = flashState
      if (state === null) return false
      const needle = state.needle
      const context = typeof needle === 'string' && needle !== ''
        ? snippetContext(String(state.snippet ?? ''), normalizePassageText(needle))
        : null
      const alive = highlightedRow !== null && highlightedRow.isConnected !== false
      if (alive) {
        // 节点还在：文字节点可能被换掉，重新登记一次文字高亮。
        if (context !== null) {
          const found = bestMatchIn(highlightedRow, needle, context)
          if (found !== null) markMatched(found.range)
        }
        return true
      }
      const scroller = findScroller()
      if (scroller === null) return false
      const next = findTurnRow(scroller, state.turn, state.hit)
      if (next === null) return false
      highlightedRow = next
      try { next.classList.add('dsj-jump-flash') } catch (error) { /* 忽略 */ }
      if (context !== null) {
        const found = bestMatchIn(next, needle, context)
        if (found !== null) markMatched(found.range)
      }
      return true
    }

    /** watchdog 的一次心跳：到期收掉，否则保证高亮还在。 */
    function flashTick () {
      if (flashState === null) {
        stopFlash()
        return
      }
      if (Date.now() >= flashState.deadline) {
        stopFlash()
        return
      }
      reapplyFlash()
    }

    /**
     * 高亮目标节点；同一轮/跨轮连续跳转都先清掉上一个。
     *
     * 高亮默认留 15 秒（跳得慢还会加长），期间由 watchdog 负责「别被重渲染吃掉」。
     * @param {Element} row 目标节点
     * @param {{holdMs?: number, needle?: string, snippet?: string, turn?: number, hit?: object}} [options]
     */
    function flash (row, options) {
      const settings = options !== null && typeof options === 'object' ? options : {}
      const holdMs = Number.isFinite(settings.holdMs) && settings.holdMs > 0 ? settings.holdMs : HIGHLIGHT_MS
      try {
        if (highlightTimer !== null) {
          clearInterval(highlightTimer)
          highlightTimer = null
        }
        if (highlightedRow !== null && highlightedRow !== row) {
          try { highlightedRow.classList.remove('dsj-jump-flash') } catch (error) { /* 忽略 */ }
        }
        highlightedRow = row
        row.classList.add('dsj-jump-flash')
        flashState = {
          deadline: Date.now() + holdMs,
          needle: typeof settings.needle === 'string' ? settings.needle : '',
          snippet: typeof settings.snippet === 'string' ? settings.snippet : '',
          turn: Number.isFinite(settings.turn) ? settings.turn : 0,
          hit: settings.hit ?? null,
        }
        highlightTimer = setInterval(flashTick, FLASH_WATCHDOG_MS)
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
     * 在元素内找 needle 的第一处文本命中，返回它的 Range（只读，不改 DOM）。
     * 折叠内容、找不到、或环境没有 TreeWalker/Range 时返回 null。
     */
    function findMatchRange (element, needle) {
      const query = typeof needle === 'string' ? needle : ''
      if (query === '' || element === null || element === undefined) return null
      const found = bestMatchIn(element, query, null)
      return found === null ? null : found.range
    }

    /** Range 的几何；不可见（折叠 / display:none）时返回 null。 */
    function rangeRect (range) {
      try {
        const rect = range.getBoundingClientRect()
        if (!rect) return null
        if (!(rect.height > 0) && !(rect.width > 0)) return null
        return rect
      } catch (error) { return null }
    }

    /**
     * 把命中文本对齐到视口上方 REVEAL_ANCHOR_RATIO 处。
     * 只动会话滚动容器（不用 scrollIntoView，避免顺带滚动页面或外层容器）。
     * @returns 对齐后是否仍在视口内
     */
    function alignRange (range, scroller) {
      const rect = rangeRect(range)
      if (rect === null || scroller === null || scroller === undefined) return false
      let port = null
      try { port = scroller.getBoundingClientRect() } catch (error) { return false }
      if (port === null) return false
      // 真实 DOM 的 rect 一定有 height；缺失时用 top/bottom 兜底，免得环境差异直接放弃对齐。
      const portHeight = port.height > 0 ? port.height : (port.bottom - port.top)
      if (!(portHeight > 0)) return false
      const wantedTop = port.top + portHeight * REVEAL_ANCHOR_RATIO - rect.height / 2
      const delta = rect.top - wantedTop
      if (Math.abs(delta) > 1) {
        try {
          const max = typeof scroller.scrollHeight === 'number' && typeof scroller.clientHeight === 'number'
            ? Math.max(0, scroller.scrollHeight - scroller.clientHeight)
            : Number.POSITIVE_INFINITY
          scroller.scrollTop = Math.min(max, Math.max(0, scroller.scrollTop + delta))
        } catch (error) { /* 忽略 */ }
      }
      // 用写入之后的几何判断「是否真的落进视口」，而不是写入前的。
      const after = rangeRect(range) ?? rect
      return after.top >= port.top + 1 && after.bottom <= port.bottom - 1
    }

    /**
     * 精确落点：按命中文本对齐，并等布局稳定后再校准一次。
     *
     * 「跳得不准」的两个来源都在这里处理：
     * 1. 只居中整段时，命中的那一句可能落在视口外（段落比视口还高时更明显）；
     * 2. 落位后宿主的懒加载 / 图片 / 代码高亮会改内容高度，位置跟着漂。
     * 所以按文本范围定位，并连续测量到连续两次一致（最多 REVEAL_SETTLE_MS）。
     *
     * @returns 是否用文本范围完成了对齐（false 表示找不到范围，调用方退回整块居中）
     */
    async function revealMatched (element, scroller, needle, snippet, generation) {
      const context = typeof snippet === 'string' && snippet !== ''
        ? snippetContext(snippet, normalizePassageText(needle))
        : null
      let best = bestMatchIn(element, needle, context)
      let range = best === null ? null : best.range
      if (range === null) return false
      markMatched(range)
      let previousTop = null
      const startedAt = Date.now()
      for (;;) {
        if (typeof generation === 'number' && generation !== jumpGeneration) return false
        if (!alignRange(range, scroller)) {
          // 对不进去（容器几何缺失或已折叠）就不再挣扎，交给整块居中兜底。
          if (rangeRect(range) === null) return false
        }
        await sleep(REVEAL_SETTLE_POLL_MS)
        if (typeof generation === 'number' && generation !== jumpGeneration) return false
        // 懒加载可能换掉文本节点：重新取一份，旧 Range 已失效就重新登记高亮
        const again = bestMatchIn(element, needle, context)
        if (again !== null && again.range !== range) {
          range = again.range
          markMatched(range)
        }
        const after = rangeRect(range)
        if (after === null) return false
        const stable = previousTop !== null && Math.abs(after.top - previousTop) <= REVEAL_STABLE_PX
        if (stable || Date.now() - startedAt >= REVEAL_SETTLE_MS) {
          // 最后一次校准：把稳定过程里积累的位移吃掉
          const settled = alignRange(range, scroller)
          debugLog('reveal: 文本落点', { stable, top: after.top, ms: Date.now() - startedAt })
          return settled
        }
        previousTop = after.top
      }
    }

    /**
     * 把命中位置送进视口。
     *
     * 有命中词时先走**精确落点**（按文本范围对齐 + 等布局稳定）；
     * 找不到文本范围（折叠内容、换行/全半角差异）时退回整块居中，
     * 并保留原来的「滚动后校验一次」。
     * 仍不在视口时只警告，不判失败（目标已加载即算跳转成功）。
     *
     * @param {Element} row 段落或整轮节点
     * @param {Element} scroller 会话滚动容器
     * @param {{needle?: string, generation?: number}} [context]
     */
    async function revealRow (row, scroller, context) {
      const settings = context !== null && typeof context === 'object' ? context : {}
      // 新一次跳转开始：上一次的命中文字高亮先撤掉，避免两句同时亮着。
      clearMatched()
      if (typeof settings.needle === 'string' && settings.needle !== '') {
        let matched = false
        try {
          matched = await revealMatched(row, scroller, settings.needle, settings.snippet, settings.generation)
        } catch (error) {
          debugLog('reveal: 精确落点异常，退回整块居中', String(error))
          matched = false
        }
        if (matched) return true
        debugLog('reveal: 未找到命中文本范围，退回整块居中', { needle: settings.needle })
      }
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
      // 没确认落进视口就如实返回 false：调用方据此提示「没跳到」。
      return isRowVisible(row, scroller)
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
      lastJumpPartial = false

      // 等 openSession 真的把目标会话挂上：轮数越多首屏越慢，固定睡 120ms 会在旧会话的
      // DOM 里点轨道，于是「打开了会话却没跳到对应轮」。超时也继续尝试（只是记一笔）。
      const initialDelayMs = Number.isFinite(settings.initialDelayMs) ? settings.initialDelayMs : JUMP_INITIAL_DELAY_MS
      const sessionWaitCap = Number.isFinite(settings.timeoutMs) ? settings.timeoutMs : JUMP_SESSION_WAIT_MS
      const sessionWaitMs = Number.isFinite(settings.sessionWaitMs)
        ? settings.sessionWaitMs
        : Math.min(JUMP_SESSION_WAIT_MS, sessionWaitCap)
      const sessionReady = await waitForTargetSession(targetSessionId, initialDelayMs, sessionWaitMs)
      if (generation !== jumpGeneration) return false
      debugLog('jump: 会话就绪', { ready: sessionReady, wanted: targetSessionId, waitedMs: sessionWaitMs })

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
          const row = (await locatePassage(wait.scroller, targetTurn, settings.hit, generation)) ?? wait.row
          const reveal = await revealRow(row, wait.scroller, {
            needle: settings.hit?.query, snippet: settings.hit?.snippet, generation,
          })
          flash(row, { holdMs: highlightHoldFor(startedAt), needle: settings.hit?.query, snippet: settings.hit?.snippet, turn: targetTurn, hit: settings.hit })
          if (reveal === false) {
            lastJumpPartial = true
            lastJumpFailure = `已到第 ${targetTurn} 轮，但页面没有滚动过去（可能被宿主的滚动覆盖）。可以手动滚动看看，或点重试。`
            logJumpDone('rail-partial', targetTurn, startedAt)
            return false
          }
          logJumpDone('rail', targetTurn, startedAt)
          return true
        }
        // 点的是「加载并跳转到第 N 轮」时宿主可能还在慢慢加载：再给这一轮本身一次
        // （不带原词要求的）机会。它一旦出现就停在那一轮，不回退慢路径 —— 回退会把
        // scrollTop 拽回顶部，等于把刚完成的跳转撤销掉，也就是「打开了会话却没跳过去」。
        const settleSettings = {
          ...settings,
          hit: undefined,
          railTimeoutMs: Number.isFinite(settings.railSettleTimeoutMs)
            ? settings.railSettleTimeoutMs
            : RAIL_LANDED_WAIT_MS,
        }
        const settle = await waitRailTurn(targetTurn, targetSessionId, settleSettings, generation)
        if (settle.row !== null) {
          await revealRow(settle.row, settle.scroller)
          flash(settle.row, { holdMs: highlightHoldFor(startedAt), turn: targetTurn })
          lastJumpPartial = true
          lastJumpFailure = `已到第 ${targetTurn} 轮，但可见正文中未找到原词。可以展开该轮的折叠内容后重试。`
          debugLog('rail: 轮次已到但未认到原词，停在原地', { turn: targetTurn, waitedMs: settle.elapsed })
          logJumpDone('rail-row', targetTurn, startedAt)
          return false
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
          const row = await locatePassage(scroller, targetTurn, settings.hit, generation)
          if (row !== null) {
            // 目标一出现就停止轮询：先滚动、校验，再高亮。
            const reveal = await revealRow(row, scroller, {
              needle: settings.hit?.query, snippet: settings.hit?.snippet, generation,
            })
            flash(row, { holdMs: highlightHoldFor(startedAt), needle: settings.hit?.query, snippet: settings.hit?.snippet, turn: targetTurn, hit: settings.hit })
            if (reveal === false) {
              lastJumpPartial = true
              lastJumpFailure = `已到第 ${targetTurn} 轮，但页面没有滚动过去（可能被宿主的滚动覆盖）。可以手动滚动看看，或点重试。`
              logJumpDone('scroll-partial', targetTurn, startedAt)
              return false
            }
            logJumpDone('scroll', targetTurn, startedAt)
            return true
          }

          if (settings.hit?.query) {
            const loadedRow = findTurnRow(scroller, targetTurn)
            if (loadedRow !== null) {
              await revealRow(loadedRow, scroller)
              lastJumpPartial = true
              if (generation !== jumpGeneration) return false
              lastJumpFailure = `已到第 ${targetTurn} 轮，但可见正文中未找到原词。可以展开该轮的折叠内容后重试。`
              return false
            }
          }

          // 顶到顶部，触发 Chat 的历史自动分页。
          try { scroller.scrollTop = 0 } catch (error) { /* 忽略 */ }
          // 长会话要翻很多页，早点开始点「加载更早」（按钮 loading 时会自己 return）。
          if (attempt % 2 === 0) clickLoadEarlier()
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

      /** 失败落盘：partial 表示「到了那一轮，但没停到那一句」。 */
      function markFailed (sessionId, turn, message, retries, partial) {
        store.set({
          status: 'failed',
          sessionId,
          turn,
          message,
          retries: retries ?? 0,
          partial: partial === true,
        })
      }

      /** 这次失败是不是「到了但没对上一句」。 */
      function partialOf () {
        try {
          return typeof deps.isPartial === 'function' ? deps.isPartial() === true : false
        } catch (error) { return false }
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
              store.set({ status: 'idle', message: '', partial: false })
            } else {
              markFailed(
                sessionId,
                turn,
                failureReason('跳转未完成：未找到轮次轨道，逐页回溯也没找到目标轮次'),
                0,
                partialOf(),
              )
            }
            return ok
          })
          .catch(function (error) {
            console.warn('[dsh-search-jump] 跳转异常：', error)
            markFailed(sessionId, turn, error instanceof Error ? error.message : String(error), 0, false)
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
                partialOf(),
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
      // 跳得慢时先显示「正在定位」，避免用户以为点了没反应；
      // 失败/只到轮次没到那一句时留着，直到手动关闭或重试。
      const [slow, setSlow] = React.useState(false)
      React.useEffect(function () {
        if (state.status !== 'running') {
          setSlow(false)
          return undefined
        }
        setSlow(false)
        const timer = setTimeout(function () { setSlow(true) }, NOTICE_DELAY_MS)
        return function () { clearTimeout(timer) }
      }, [state.status, state.turn, state.retries])

      const running = state.status === 'running'
      const failed = state.status === 'failed'
      if (!failed && !(running && slow)) return null
      const partial = failed && state.partial === true
      const where = state.turn > 0 ? '第 ' + state.turn + ' 轮' : '该轮'
      let text
      if (running) {
        text = '正在定位' + (state.turn > 0 ? '：第 ' + state.turn + ' 轮…' : '…')
      } else if (partial) {
        text = '已到' + where + '，但没停到那一句' + (state.message === '' ? '' : '：' + state.message)
      } else {
        text = '没跳到' + (state.turn > 0 ? '第 ' + state.turn + ' 轮' : '目标位置') +
          (state.message === '' ? '' : '：' + state.message)
      }
      return React.createElement('div', {
        className: 'dsj-toast',
        role: failed ? 'alert' : 'status',
        'data-kind': running ? 'running' : (partial ? 'partial' : 'failed'),
      },
        running ? React.createElement('span', { className: 'dsj-spinner', 'aria-hidden': true }) : null,
        React.createElement('span', { className: 'dsj-toast-text' }, text),
        failed ? React.createElement('button', {
          type: 'button',
          className: 'dsj-retry-btn',
          onClick: function () { props.onRetry?.() },
        }, '重试') : null,
        failed ? React.createElement('button', {
          type: 'button',
          className: 'dsj-retry-btn',
          onClick: function () { props.onDismiss?.() },
        }, '关闭') : null,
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
        isPartial: function () { return lastJumpPartial },
        clearFailure: function () { lastJumpFailure = ''; lastJumpPartial = false },
      })

      /** 点结果：关面板 → 开会话 → 跳到轮次；标题命中只打开会话。 */
      const openHit = function (hit) {
        if (hit === null || typeof hit !== 'object') return
        const sessionId = typeof hit.sessionId === 'string' ? hit.sessionId : ''
        if (sessionId === '') return
        const turn = Number(hit.turn)
        const hasTurn = Number.isFinite(turn) && turn > 0
        // openSession 自己会替换主视图引用；先关面板会触发一次导航，
        // 可能把随后的会话打开当成「晚到的提交」取消掉，所以顺序必须是先开会话。
        const opened = openSession(sessionId)
        if (!opened) {
          // 连会话都没打开也要说清楚，别静默什么都不发生。
          jumpStore.set({
            status: 'failed',
            sessionId,
            turn: hasTurn ? turn : 0,
            message: '打不开这个会话（会话导航不可用，或会话已被删除 / 归档）。',
            retries: 0,
            partial: false,
          })
          try { closePanel() } catch (error) { /* ignore */ }
          return
        }
        if (hasTurn) {
          jumpController.run(hit)
        } else {
          jumpStore.set({ status: 'idle', sessionId: '', turn: 0, message: '', retries: 0, partial: false })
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
        lastJumpPartial: function () { return lastJumpPartial },
        highlightHoldFor: highlightHoldFor,
        highlightMs: HIGHLIGHT_MS,
        highlightMaxBonusMs: HIGHLIGHT_MAX_BONUS_MS,
        flashTick: flashTick,
        reapplyFlash: reapplyFlash,
        stopFlash: stopFlash,
        noticeDelayMs: NOTICE_DELAY_MS,
        findMatchRange: findMatchRange,
        bestMatchIn: bestMatchIn,
        snippetContext: snippetContext,
        occurrenceScore: occurrenceScore,
        dedupeHits: dedupeHits,
        dedupeGroups: dedupeGroups,
        contentKey: contentKey,
        alignRange: alignRange,
        revealRow: revealRow,
        markMatched: markMatched,
        clearMatched: clearMatched,
        highlightName: MATCH_HIGHLIGHT_NAME,
        findRailAnchor: findRailAnchor,
        railBelongsToSession: railBelongsToSession,
        railTickGeometry: railTickGeometry,
        passageScore: passageScore,
        passageInTurn: passageInTurn,
        expandCollapsedTurn: expandCollapsedTurn,
        locatePassage: locatePassage,
        waitForTargetSession: waitForTargetSession,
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
        appendHits: appendHits,
        matchingPassage: matchingPassage,
        turnRows: turnRows,
        autoContinuePlan: autoContinuePlan,
        createRequestTracker: createRequestTracker,
        pageSize: PAGE_SIZE,
        perSession: PER_SESSION,
      },
    }
  },
})
