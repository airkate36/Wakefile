/**
 * wakefile-core — P3-beta new-session Identity Picker (DSH Web client half).
 *
 * A plain single-file CJS factory for the DSH module loader:
 *   window.__ModuleLoader__.load({ id: 'wakefile-core', factory(require) { ... } })
 * Only `react` (and, when available, `react-dom` for the portal) is resolved
 * from the host module table. No DSH internal client package is required here.
 * All reads/writes/validation happen on the Host through the Connection RPC
 * channel `/wakefile` (see README "P3-beta Client 协议").
 */
;(function loadClientBundle() {
  var loader = typeof window !== 'undefined' && window ? window.__ModuleLoader__ : undefined
  if (!loader || typeof loader.load !== 'function') return
  try {
    loader.load({
      id: 'wakefile-core',
      factory: function (require) {
        var React = require('react')
        var h = React.createElement
        var useState = React.useState
        var useEffect = React.useEffect
        var useRef = React.useRef
        var useCallback = React.useCallback

        var ReactDOM = null
        try {
          ReactDOM = require('react-dom')
        } catch (ignored) {
          ReactDOM = null
        }

        // ------------------------------------------------------------------
        // Constants
        // ------------------------------------------------------------------
        var NS = 'wakefile'
        var SLOT = 'conversation.hero.options'
        var SLOT_ID = 'wakefile.picker'
        var RPC_CHANNEL = '/wakefile'
        var STYLE_ID = 'wakefile-picker-style'
        var POPOVER_ID = 'wakefile-popover'
        var SETTINGS_SLOT = 'settings.section'
        var SETTINGS_ID = 'wakefile-settings'

        function warn(msg, err) {
          try {
            if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
              console.warn('[wakefile] ' + msg, err === undefined ? '' : err)
            }
          } catch (ignored) {
            /* nothing left to contain */
          }
        }

        // ------------------------------------------------------------------
        // Pure helpers (also exposed through the non-enumerable __test hook)
        // ------------------------------------------------------------------

        function firstChar(name) {
          var text = name === null || name === undefined ? '' : String(name).trim()
          if (!text) return '?'
          var chars = Array.from(text)
          return chars.length ? chars[0].toUpperCase() : '?'
        }

        // ------------------------------------------------------------------
        // v0.4.2: "接续旧对话" list model (pure; exported through __test).
        // ------------------------------------------------------------------
        var ANCHOR_UNAVAILABLE_GROUP = '__unavailable__'

        function anchorTimeValue(a) {
          var t = a && typeof a.lastActive === 'string' && a.lastActive ? Date.parse(a.lastActive) : NaN
          if (isNaN(t)) t = a && typeof a.time === 'string' ? Date.parse(a.time) : NaN
          return isNaN(t) ? 0 : t
        }

        function anchorUnavailable(a) {
          return !!a && (a.status !== 'ok' || a.identityKnown === false)
        }

        // Plain substring / prefix matching only (the query is never a RegExp).
        function anchorMatches(a, query) {
          var q = String(query || '').trim().toLowerCase()
          if (!q) return true
          var title = String(a.title || '').toLowerCase()
          if (title.indexOf(q) !== -1) return true
          var gist = String(a.gist || '').toLowerCase()
          if (gist.indexOf(q) !== -1) return true
          var id = String(a.anchorId || '').toLowerCase()
          if (id === q) return true
          return q.length >= 4 && id.indexOf(q) === 0
        }

        function buildAnchorModel(anchors, opts) {
          var query = opts && typeof opts.query === 'string' ? opts.query.trim() : ''
          var searching = query.length > 0
          // A non-empty search deliberately crosses archived / unavailable rows.
          var showAll = !!(opts && opts.includeArchived) || searching
          var list = Array.isArray(anchors) ? anchors : []
          var hidden = 0
          var rows = []
          for (var i = 0; i < list.length; i++) {
            var a = list[i]
            if (!anchorMatches(a, query)) continue
            // archived === null means "unknown": never treated as archived.
            if (!showAll && (a.archived === true || anchorUnavailable(a))) {
              hidden++
              continue
            }
            rows.push(a)
          }
          rows.sort(function (x, y) {
            var d = anchorTimeValue(y) - anchorTimeValue(x)
            if (d !== 0) return d
            return String(x.anchorId) < String(y.anchorId) ? -1 : 1
          })
          var groups = []
          var byKey = {}
          for (var j = 0; j < rows.length; j++) {
            var r = rows[j]
            var key = r.identityKnown === false || !r.identityName ? ANCHOR_UNAVAILABLE_GROUP : String(r.identityId)
            if (!byKey[key]) {
              byKey[key] = { key: key, name: key === ANCHOR_UNAVAILABLE_GROUP ? '身份不可用' : String(r.identityName), rows: [] }
              groups.push(byKey[key])
            }
            byKey[key].rows.push(r)
          }
          for (var g = 0; g < groups.length; g++) {
            groups[g].title = groups[g].name + ' · ' + groups[g].rows.length
          }
          return { groups: groups, count: rows.length, hidden: hidden, searching: searching, query: query }
        }

        function anchorSuccessorText(a) {
          var succ = a && Array.isArray(a.successors) ? a.successors : []
          if (!succ.length) return ''
          var parts = []
          for (var i = 0; i < succ.length; i++) parts.push(succ[i].title || succ[i].shortId || succ[i].sessionId)
          return '由 ' + parts.join('、') + ' 接续'
        }

        function pad2(n) {
          return n < 10 ? '0' + n : '' + n
        }

        function formatTime(iso) {
          if (typeof iso !== 'string' || !iso) return ''
          var d = new Date(iso)
          if (isNaN(d.getTime())) return ''
          return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
        }

        // Soul entry line diff (pure): compare old vs new text line by line and
        // return [{ t: 'same'|'del'|'add', v: string }] in order.
        function soulDiffLines(oldText, newText) {
          var a = String(oldText == null ? '' : oldText).split('\n')
          var b = String(newText == null ? '' : newText).split('\n')
          var n = a.length
          var m = b.length
          var dp = []
          var i, j
          for (i = 0; i <= n; i++) { dp[i] = []; for (j = 0; j <= m; j++) dp[i][j] = 0 }
          for (i = n - 1; i >= 0; i--) {
            for (j = m - 1; j >= 0; j--) {
              dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
            }
          }
          var out = []
          i = 0
          j = 0
          while (i < n && j < m) {
            if (a[i] === b[j]) { out.push({ t: 'same', v: a[i] }); i++; j++ }
            else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: 'del', v: a[i] }); i++ }
            else { out.push({ t: 'add', v: b[j] }); j++ }
          }
          while (i < n) { out.push({ t: 'del', v: a[i] }); i++ }
          while (j < m) { out.push({ t: 'add', v: b[j] }); j++ }
          return out
        }

        function soulEscapeHtml(s) {
          return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        }

        // Escaped HTML for the red/green inline diff preview (used for both the
        // initial render and the live onInput update).
        function soulDiffHtml(oldText, newText) {
          var ops = soulDiffLines(oldText, newText)
          var html = ''
          for (var i = 0; i < ops.length; i++) {
            var op = ops[i]
            var line = soulEscapeHtml(op.v === '' ? ' ' : op.v)
            if (op.t === 'del') html += '<span class="ai-idp-soul-del">- ' + line + '</span>'
            else if (op.t === 'add') html += '<span class="ai-idp-soul-add">+ ' + line + '</span>'
            else html += '<span class="ai-idp-soul-same">' + line + '</span>'
            html += '\n'
          }
          return html
        }

        /**
         * Window-relative fixed placement for the 380px popover: clamped
         * horizontally with a 12px gutter, below the chip by default, flipped
         * above when the measured popover height would overflow the viewport.
         */
        function computePos(rect, popHeight, vw, vh) {
          var viewW = typeof vw === 'number' ? vw : 1280
          var viewH = typeof vh === 'number' ? vh : 800
          var width = Math.min(380, viewW - 24)
          var maxLeft = Math.max(12, viewW - width - 12)
          var left = Math.min(Math.max(12, rect.left), maxLeft)
          var top = rect.bottom + 8
          var height = typeof popHeight === 'number' && popHeight > 0 ? popHeight : 0
          if (height && top + height > viewH - 12) {
            var above = rect.top - 8 - height
            top = above >= 12 ? above : Math.max(12, viewH - 12 - height)
          }
          return { left: Math.round(left), top: Math.round(top), width: Math.round(width) }
        }

        function errorTitle(err) {
          var code = err && err.code ? String(err.code) : ''
          var msg = err && err.message ? String(err.message) : ''
          if ((code === 'INVALID_ARGS' || code === 'SCHEMA_INVALID' || code === 'IDENTITY_INVALID') && /persona|人格包/i.test(msg)) return '人格包不可用'
          if (code === 'IDENTITY_NOT_FOUND') return '这个身份已被删除'
          if (code === 'IDENTITY_INVALID' || code === 'IDENTITY_ID_CONFLICT') return '身份记录损坏'
          if (code === 'ANCHOR_UNAVAILABLE') return '锚点不可用'
          if (code === 'ANCHOR_IDENTITY_MISSING') return '原对话的身份已删除'
          if (code === 'ANCHOR_IDENTITY_CONFLICT') return '接续身份冲突'
          if (code === 'PENDING_INVALID') return '选择记录损坏'
          if (code === 'STATE_IO_ERROR') return '读取失败'
          if (code === 'SESSION_IDENTITY_LOCKED') return '身份选择已锁定'
          if (code === 'IDENTITY_EXISTS') return '这个标识已被占用'
          if (code === 'IDENTITY_ID_CONFLICT') return '这个标识已被占用'
          if (code === 'DEFINITION_VERSION_CONFLICT') return '定义已被别处修改'
          if (code === 'DEFINITION_VERSION_NOT_FOUND') return '定义版本不存在'
          if (code === 'DEFINITION_INVALID' || code === 'DEFINITION_OVER_BUDGET' || code === 'SCHEMA_INVALID') return '定义未通过校验'
          if (code === 'IDENTITY_MISSING') return '这个身份已不存在'
          if (code === 'DEFINITION_PROPOSAL_NOT_FOUND') return '提议不存在'
          if (code === 'DEFINITION_PROPOSAL_INVALID') return '提议状态不可操作'
          if (code === 'CANDIDATE_NOT_FOUND') return '候选不存在'
          if (code === 'CANDIDATE_ALREADY_DECIDED') return '候选已处理'
          if (code === 'CANDIDATE_INVALID' || code === 'CANDIDATE_APPLY_CONFLICT') return '候选状态不可操作'
          if (code === 'PROVIDER_ERROR' || code === 'PROVIDER_TIMEOUT' || code === 'PROVIDER_DEFAULT_MISSING' || code === 'PROVIDER_UNTRUSTED') return '记忆写入失败'
          if (code === 'INVALID_ARGS') return '请求未通过校验'
          return '身份不可用'
        }

        function errorDetail(err) {
          var code = err && err.code ? String(err.code) : ''
          var field = err && err.details && err.details.field ? err.details.field : ''
          // P4-D3b: a rejected persona pack carries the Host's specific reason
          // (missing/invalid pack.json, bad slug); show it instead of the
          // generic identity copy.
          if ((code === 'IDENTITY_INVALID' || code === 'SCHEMA_INVALID' || code === 'INVALID_ARGS') && err && err.message && /persona|人格包/i.test(String(err.message))) {
            return String(err.message)
          }
          if (code === 'IDENTITY_NOT_FOUND') return '该身份已删除，请改选其他身份，或这次先不启用。'
          if (code === 'IDENTITY_INVALID') return '身份记录损坏，请改选其他身份，或这次先不启用。'
          if (code === 'IDENTITY_ID_CONFLICT' || code === 'IDENTITY_EXISTS') return '已有同名标识的身份，请换一个 slug 或名字。'
          if (code === 'ANCHOR_UNAVAILABLE') return '这条对话接续的锚点已不可用，请改选其他身份或不启用。'
          if (code === 'ANCHOR_IDENTITY_MISSING') return '旧对话原本绑定的身份已删除，请改选其他身份或不启用。'
          if (code === 'ANCHOR_IDENTITY_CONFLICT') return '接续身份与旧对话的身份冲突，请改选其他身份或不启用。'
          if (code === 'PENDING_INVALID') return '本次对话的选择记录已损坏，请重新选择身份或不启用。'
          if (code === 'STATE_IO_ERROR') return '身份服务暂时无法读取记录，请稍后重试。'
          if (code === 'SESSION_IDENTITY_LOCKED') return '首条消息已发送，本次对话的身份已锁定；如需更换请新建会话。'
          if (code === 'DEFINITION_VERSION_CONFLICT') return '定义已在别处改过，请关闭后重开当前表单'
          if (code === 'DEFINITION_VERSION_NOT_FOUND') return err && err.message ? String(err.message) : '要保存的定义版本已不存在，请关闭后重开当前表单。'
          if (code === 'IDENTITY_MISSING') return '该身份已被删除，无法保存定义；请关闭后重新打开。'
          if (code === 'DEFINITION_PROPOSAL_NOT_FOUND') return '这条提议已不存在，请返回列表刷新。'
          if (code === 'DEFINITION_PROPOSAL_INVALID') return err && err.message ? String(err.message) : '这条提议已被处理，无法重复操作。'
          if (code === 'CANDIDATE_NOT_FOUND') return '这条候选已不存在，请返回列表刷新。'
          if (code === 'CANDIDATE_ALREADY_DECIDED') return '这条候选已被处理，请返回列表刷新。'
          if (code === 'CANDIDATE_INVALID' || code === 'CANDIDATE_APPLY_CONFLICT' || code === 'PROVIDER_ERROR' || code === 'PROVIDER_TIMEOUT' || code === 'PROVIDER_DEFAULT_MISSING' || code === 'PROVIDER_UNTRUSTED') {
            return err && err.message ? String(err.message) : '这条候选暂时无法处理，请稍后重试。'
          }
          if (code === 'DEFINITION_INVALID' || code === 'DEFINITION_OVER_BUDGET' || code === 'SCHEMA_INVALID') return err && err.message ? String(err.message) : '定义内容不合法，请检查后重试。'
          if (code === 'INVALID_ARGS') return err && err.message ? String(err.message) : '请求参数不合法，请检查后重试。'
          if (field === 'workspace') return '本工作区默认身份不可用，请改选其他身份或点「不启用」。'
          return err && err.message ? String(err.message) : '请改选其他身份，或这次先不启用。'
        }

        /**
         * Derive everything the hero chip shows from one Host `state` value.
         * Host decides validity; the Client only renders.
         */
        function deriveChip(state) {
          var sel = (state && state.selection) || {}
          var ws = (state && state.workspace) || {}
          var err = sel.error || null
          var out = { tone: 'normal', value: '', note: null, error: null, locked: false, sending: false }
          var wsName = ws.identityName || ws.slug || '工作区'

          if (sel.locked) {
            out.locked = true
            out.tone = 'muted'
            out.value = sel.mode === 'none' ? '不启用' : (sel.identityName || sel.identityId || '已锁定')
            out.note = '已锁定'
            out.error = err
            return out
          }
          if (err) {
            var name = sel.identityName || sel.identityId || ''
            out.error = err
            out.tone = 'error'
            if (err.field === 'workspace') {
              out.value = '默认身份失效'
            } else if (err.field === 'anchor' || /^ANCHOR_/.test(String(err.code || ''))) {
              out.value = '锚点不可用'
              out.note = err.code === 'ANCHOR_IDENTITY_MISSING' ? '原对话的身份已删除' : '这条对话接续的锚点已不可用'
            } else if (err.code === 'PENDING_INVALID') {
              out.value = name ? name + ' · 不可用' : '选择记录损坏'
            } else {
              out.value = (name ? name + ' · ' : '') + '不可用'
            }
            return out
          }
          if (sel.source === 'pending') {
            if (sel.mode === 'none') {
              out.tone = 'muted'
              out.value = '不启用'
              out.note = '本次对话不注入人格'
              return out
            }
            if (sel.mode === 'identity' && (sel.identityId || sel.identityName)) {
              out.tone = 'override'
              out.value = (sel.identityName || sel.identityId) + (sel.anchorId ? ' · 接续…' : '')
              if (state.overridesWorkspace && ws.identityName) {
                out.note = '与工作区默认不同（默认：' + ws.identityName + '）'
              }
              return out
            }
          }
          if (sel.source === 'workspace') {
            if (ws.mapped === false) {
              /* fall through: an unmapped workspace has no default to trust */
            } else if (ws.valid === false || ws.error) {
              out.tone = 'error'
              out.error = ws.error || { code: 'IDENTITY_INVALID', message: '工作区默认身份不可用', details: { field: 'workspace' } }
              out.value = '默认身份失效'
              return out
            } else if (sel.identityName) {
              out.value = sel.identityName
              return out
            }
            if (ws.slug) {
              out.tone = 'error'
              out.error = ws.error || { code: 'IDENTITY_INVALID', message: '工作区默认身份不可用', details: { field: 'workspace' } }
              out.value = '默认身份失效'
              return out
            }
            out.value = '未绑定，选择身份'
            return out
          }
          if (ws.slug && ws.valid === false) {
            out.tone = 'error'
            out.error = ws.error || { code: 'IDENTITY_INVALID', message: '工作区默认身份不可用', details: { field: 'workspace' } }
            out.value = '默认身份失效'
            return out
          }
          out.value = '未绑定，选择身份'
          return out
        }

        function workspaceBadge(state) {
          var ws = (state && state.workspace) || {}
          if (ws.slug) return String(ws.slug)
          if (ws.identityId) return String(ws.identityId)
          return '未绑定'
        }

        function defaultDescription(state) {
          var ws = (state && state.workspace) || {}
          if (!ws.mapped) return '本工作区未绑定身份；直接发送 = 不注入'
          if (ws.valid && ws.identityName) return (ws.slug || '工作区') + ' 当前默认：' + ws.identityName
          if (ws.slug) return '工作区默认 · ' + ws.slug + ' 当前不可用'
          return '工作区默认身份不可用'
        }

        // P4-D3b: persona pack labels. `default` keeps the implicit legacy name.
        function packDisplayName(pack, slug) {
          if (slug === 'default' || (pack && pack.isDefault)) return '默认人格'
          if (pack && pack.name) return String(pack.name)
          return String(slug || 'default')
        }

        function findIdentityItem(state, id) {
          if (!state || !id) return null
          var items = (state.identities && state.identities.items) || []
          for (var i = 0; i < items.length; i++) {
            if (items[i] && items[i].id === id) return items[i]
          }
          return null
        }

        function packDisplayFor(state, identityId, slug) {
          var it = findIdentityItem(state, identityId)
          var packs = (it && it.persona_packs) || []
          var found = null
          for (var i = 0; i < packs.length; i++) {
            if (packs[i] && packs[i].slug === slug) found = packs[i]
          }
          return packDisplayName(found, slug)
        }

        // Non-default pack marker appended after the identity name on the hero chip.
        function packSuffix(state, selection, identityId) {
          var sel = selection || {}
          var slug = typeof sel.personaPack === 'string' && sel.personaPack ? sel.personaPack : 'default'
          if (slug === 'default') return ''
          return ' · 人格 ' + packDisplayFor(state, identityId || sel.identityId, slug)
        }

        function packsOfIdentity(state, identityId) {
          var it = findIdentityItem(state, identityId)
          var list = (it && it.persona_packs) || []
          var out = []
          for (var i = 0; i < list.length; i++) if (list[i] && list[i].slug) out.push(list[i])
          out.sort(function (a, b) { return (b.slug === 'default' || b.isDefault ? 1 : 0) - (a.slug === 'default' || a.isDefault ? 1 : 0) })
          return out
        }

        /**
         * The effective (identity, pack) a new-session hero may change, derived
         * only from Host state. Returns null when the session is not enabled
         * (none), is in an error state, or the identity cannot be resolved.
         */
        function effectivePackChoice(state) {
          var sel = (state && state.selection) || {}
          var ws = (state && state.workspace) || {}
          if (!state || sel.locked || sel.source === 'locked' || sel.error) return null
          if (sel.mode === 'none') return null
          if (sel.source === 'pending' && sel.mode === 'identity' && sel.identityId) {
            return { identityId: sel.identityId, slug: sel.personaPack || 'default', anchorId: sel.anchorId || null }
          }
          if (sel.source === 'workspace' && ws.mapped !== false && ws.valid !== false && !ws.error && ws.identityId) {
            return { identityId: ws.identityId, slug: sel.personaPack || 'default', anchorId: null }
          }
          return null
        }

        function noneSelected(state) {
          var sel = (state && state.selection) || {}
          return sel.mode === 'none' || sel.source === 'none'
        }

        function currentChecked(state) {
          var sel = (state && state.selection) || {}
          if (sel.source === 'pending' || sel.source === 'invalid') return { kind: sel.mode === 'none' ? 'none' : (sel.anchorId ? 'anchor' : 'identity'), id: sel.identityId || null, anchorId: sel.anchorId || null }
          return { kind: 'workspace', id: null, anchorId: null }
        }

        // ------------------------------------------------------------------
        // v0.4.3: cross-session catalog cache (module-scoped, keyed by the
        // workspace directory path the Host reports in `state.workspace.path`).
        // Populated on every successful state/select; seeds a brand-new blank
        // session so its chip renders immediately instead of a gray placeholder.
        // The seed is display-only: writes still go through the Host and are
        // overwritten by the authoritative `state` result.
        // ------------------------------------------------------------------
        // v0.4.5: the catalog is display-only, so mirror it into localStorage
        // (best-effort, bounded, versioned). A full DSH restart wipes module
        // memory; without this mirror the very first new session after a
        // restart has no seed and waits for the cold `state` RPC (~3s).
        // Reads happen once at module load; every rememberCatalog writes through.
        var CATALOG_STORAGE_KEY = 'wakefile.catalog.v1'
        var CATALOG_STORAGE_LEGACY_KEY = 'agent-identity.catalog.v1'
        var CATALOG_STORAGE_MAX = 16
        var catalogCache = { entries: {}, lastPath: null, lastAt: 0 }
        var catalogStorageLoaded = false

        function catalogStorage() {
          try {
            if (typeof window === 'undefined' || !window) return null
            var ls = window.localStorage
            if (!ls || typeof ls.getItem !== 'function' || typeof ls.setItem !== 'function') return null
            return ls
          } catch (ignored) {
            return null
          }
        }

        function validCatalogEntry(entry) {
          return !!(entry && typeof entry === 'object' && entry.workspace && typeof entry.workspace === 'object' &&
            entry.identities && Array.isArray(entry.identities.items))
        }

        function loadPersistedCatalog() {
          if (catalogStorageLoaded) return
          catalogStorageLoaded = true
          var ls = catalogStorage()
          if (!ls) return
          try {
            var raw = ls.getItem(CATALOG_STORAGE_KEY)
            if (!raw) {
              var legacyRaw = ls.getItem(CATALOG_STORAGE_LEGACY_KEY)
              if (!legacyRaw) return
              raw = legacyRaw
              try {
                ls.setItem(CATALOG_STORAGE_KEY, legacyRaw)
              } catch (ignored) {
                /* migrate best-effort */
              }
            }
            var parsed = JSON.parse(raw)
            var entries = parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : null
            if (!entries) return
            for (var path in entries) {
              if (!Object.prototype.hasOwnProperty.call(entries, path) || !path) continue
              var entry = entries[path]
              if (!validCatalogEntry(entry)) continue
              catalogCache.entries[path] = {
                workspace: entry.workspace,
                identities: entry.identities,
                at: typeof entry.at === 'number' ? entry.at : 0,
              }
            }
          } catch (ignored) {
            /* corrupt or unavailable storage: start cold */
          }
        }

        function persistCatalog() {
          var ls = catalogStorage()
          if (!ls) return
          try {
            var paths = Object.keys(catalogCache.entries)
            if (paths.length > CATALOG_STORAGE_MAX) {
              paths.sort(function (a, b) { return (catalogCache.entries[b].at || 0) - (catalogCache.entries[a].at || 0) })
              for (var i = CATALOG_STORAGE_MAX; i < paths.length; i++) delete catalogCache.entries[paths[i]]
            }
            ls.setItem(CATALOG_STORAGE_KEY, JSON.stringify({ version: 1, entries: catalogCache.entries }))
          } catch (ignored) {
            /* quota / privacy mode: the in-memory cache still works */
          }
        }

        loadPersistedCatalog()

        function rememberCatalog(value) {
          if (!value || !value.workspace) return
          var ws = value.workspace
          var path = ws && typeof ws.path === 'string' && ws.path ? ws.path : null
          if (!path) return // older Host without the path field: nothing to key on
          var now = typeof Date === 'function' ? Date.now() : 0
          catalogCache.entries[path] = {
            workspace: ws,
            identities: value.identities || { items: [], invalid: [] },
            at: now,
          }
          catalogCache.lastPath = path
          catalogCache.lastAt = now
          persistCatalog()
        }

            function wsKeyForSession(wsSnap, sessionId) {
          if (!wsSnap || !Array.isArray(wsSnap.items) || !sessionId) return null
          for (var i = 0; i < wsSnap.items.length; i++) {
            var w = wsSnap.items[i]
            if (w && Array.isArray(w.sessionIds) && w.sessionIds.indexOf(sessionId) >= 0 && typeof w.path === 'string' && w.path) {
              return w.path
            }
          }
          return null
        }

        // Build a provisional ClientState (workspace default only) for a
        // brand-new session. Never fabricates a pending/locked selection.
        function buildSeed(sessionId, entry) {
          var ws = entry.workspace || {}
          var ids = entry.identities || { items: [], invalid: [] }
          var hasDefault = !!(ws.mapped && ws.identityId && ws.identityName && !ws.error)
          var selection = {
            source: hasDefault ? 'workspace' : 'none',
            mode: hasDefault ? 'identity' : null,
            identityId: hasDefault ? ws.identityId : null,
            identityName: hasDefault ? ws.identityName : null,
            anchorId: null,
            anchorStatus: null,
            lockSource: hasDefault ? 'workspace' : null,
            locked: false,
            boundAt: null,
            selectedAt: null,
            personaPack: 'default',
            personaSwitches: [],
            error: null,
          }
          return {
            sessionId: sessionId,
            selectable: true,
            selection: selection,
            workspace: ws,
            overridesWorkspace: false,
            emphasized: false,
            identities: ids,
            anchors: [],
            anchorHost: { archiveSupported: false, archiveKnown: false, warnings: [] },
          }
        }

        function seedForSession(sessionId, wsSnap) {
            var path = wsKeyForSession(wsSnap, sessionId)
          var entry = path && catalogCache.entries[path] ? catalogCache.entries[path] : null
          if (!entry) return null
          return buildSeed(sessionId, entry)
        }

        // ------------------------------------------------------------------
        // v0.4.4: shared cross-session state cache (module-scoped, keyed by
        // sessionId, max 50 entries). Stores the last authoritative ClientState
        // the Host returned for that session. Display-only: writes still go
        // through the Host and every mount still refreshes in the background.
        // IdentityPicker and PackSwitcher read/write the SAME map.
        // ------------------------------------------------------------------
        var STATE_CACHE_MAX = 50
        var stateCache = new Map()

        function rememberState(sessionId, value) {
          if (!sessionId || !value || typeof value !== 'object') return
          if (stateCache.has(sessionId)) stateCache.delete(sessionId)
          stateCache.set(sessionId, value)
          while (stateCache.size > STATE_CACHE_MAX) {
            var oldest = stateCache.keys().next().value
            stateCache.delete(oldest)
          }
        }

        function cachedState(sessionId) {
          if (!sessionId) return null
          return stateCache.get(sessionId) || null
        }

        function forgetState(sessionId, identityId) {
          // After an identity is deleted: drop any cached snapshot that still
          // lists it (for any session), so a stale entry can never show it again.
          if (!identityId) return
          stateCache.forEach(function (value, key) {
            if (!value || !value.identities || !Array.isArray(value.identities.items)) return
            for (var i = 0; i < value.identities.items.length; i++) {
              var it = value.identities.items[i]
              if (it && it.id === identityId) { stateCache.delete(key); return }
            }
          })
          // v0.4.5: the persisted catalog may still list the deleted identity;
          // purge it too so a restart cannot seed the deleted identity.
          var catalogChanged = false
          Object.keys(catalogCache.entries).forEach(function (path) {
            var entry = catalogCache.entries[path]
            var items = entry && entry.identities && Array.isArray(entry.identities.items) ? entry.identities.items : null
            if (!items) return
            for (var i = 0; i < items.length; i++) {
              if (items[i] && items[i].id === identityId) { delete catalogCache.entries[path]; catalogChanged = true; return }
            }
          })
          if (catalogChanged) persistCatalog()
        }

        // ------------------------------------------------------------------
        // Icons
        // ------------------------------------------------------------------
        var ICONS = {
          chevron: [['path', { d: 'm8 10 4 4 4-4' }]],
          warn: [['path', { d: 'M12 4 3 20h18L12 4Z' }], ['path', { d: 'M12 10v5M12 17.5h.01' }]],
          check: [['path', { d: 'm5 12 4.5 4.5L19 7' }]],
          user: [['circle', { cx: 12, cy: 8, r: 3.5 }], ['path', { d: 'M5 20c.7-3.6 3.2-5.5 7-5.5s6.3 1.9 7 5.5' }]],
          workspace: [['rect', { x: 4, y: 4, width: 16, height: 16, rx: 4 }], ['path', { d: 'M4 9h16M9 9v11' }]],
          none: [['circle', { cx: 12, cy: 12, r: 8.5 }], ['path', { d: 'm6 18 12-12' }]],
          history: [['path', { d: 'M4 7v5h5' }], ['path', { d: 'M4.8 11a7.5 7.5 0 1 1 1.4 6.3M12 8v4l2.5 1.5' }]],
          back: [['path', { d: 'M19 12H5M11 6l-6 6 6 6' }]],
          plus: [['path', { d: 'M12 5v14M5 12h14' }]],
          right: [['path', { d: 'm9 6 6 6-6 6' }]],
          info: [['circle', { cx: 12, cy: 12, r: 8.5 }], ['path', { d: 'M12 11v5M12 8h.01' }]],
          lock: [['rect', { x: 5, y: 10, width: 14, height: 10, rx: 2.5 }], ['path', { d: 'M8 10V7a4 4 0 0 1 8 0v3M12 14v2' }]],
          persona: [['path', { d: 'M12 3 4 7l8 4 8-4-8-4Z' }], ['path', { d: 'm4 12 8 4 8-4' }], ['path', { d: 'm4 17 8 4 8-4' }]],
          gear: [['circle', { cx: 12, cy: 12, r: 3 }], ['path', { d: 'M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1' }]],
        }

        function Icon(props) {
          var name = props.name
          var size = props.size || 14
          var cls = 'ai-idp-icon' + (props.className ? ' ' + props.className : '')
          var children = []
          var parts = ICONS[name] || []
          for (var i = 0; i < parts.length; i++) {
            var tag = parts[i][0]
            var attrs = parts[i][1]
            var merged = {}
            for (var k in attrs) {
              if (Object.prototype.hasOwnProperty.call(attrs, k)) merged[k] = attrs[k]
            }
            children.push(h(tag, merged))
          }
          return h(
            'svg',
            { className: cls, width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' },
            children
          )
        }

        // ------------------------------------------------------------------
        // Styles (injected once by id; removed when the last picker unmounts)
        // ------------------------------------------------------------------
        var CSS = [
          '.ai-idp-root{display:inline-flex;align-items:center;gap:4px;min-width:0;position:relative;font-family:inherit;line-height:1}',
          '.ai-idp-chip{display:inline-flex;align-items:center;gap:4px;box-sizing:content-box;max-width:320px;height:28px;padding:0 4px 0 8px;border:1px solid transparent;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,#a6b4c2);font:inherit;font-size:13px;font-weight:500;line-height:20px;white-space:nowrap;cursor:pointer}',
          '.ai-idp-chip:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(154,181,210,.07));color:var(--dsw-alias-label-primary,#e8f0f7)}',
          '.ai-idp-chip:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#82adf2));outline-offset:2px}',
          '.ai-idp-chip:disabled{opacity:.45;cursor:default}',
          '.ai-idp-chip.is-override{color:var(--dsw-alias-state-business-primary,#a9c8f5)}',
          '.ai-idp-chip.is-muted{color:var(--dsw-alias-label-secondary,#90a0b0);font-weight:450}',
          '.ai-idp-chip.is-error{border-color:rgba(231,123,123,.6);color:#f0a8a8;padding:0 7px 0 6px}',
          '.ai-idp-chip.is-locked{cursor:default;opacity:.85}',
          '.ai-idp-chip.is-locked:hover{background:transparent}',
          '.ai-idp-chip-soft{color:var(--dsw-alias-label-tertiary,#8597a9);font-weight:400}',
          '.ai-idp-chip.is-override .ai-idp-chip-soft{color:var(--dsw-alias-state-business-primary,#82adf2)}',
          '.ai-idp-chip.is-error .ai-idp-chip-soft{color:#e29a9a}',
          '.ai-idp-chip-val{overflow:hidden;text-overflow:ellipsis}',
          '.ai-idp-chev{flex:none;color:var(--dsw-alias-label-tertiary,#71869a);transition:transform .12s}',
          '.ai-idp-chip.is-error .ai-idp-chev{color:#e29a9a}',
          '.ai-idp-icon{flex:none;fill:none;stroke:currentColor;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round}',
          '.ai-idp-note{display:inline-flex;align-items:center;gap:5px;color:var(--dsw-alias-label-tertiary,#667d94);font-size:11px;line-height:1.45;white-space:nowrap}',
          '.ai-idp-note::before{content:"";width:4px;height:4px;border-radius:50%;background:#6687ad;flex:none}',
          '.ai-idp-note.is-error{color:#f0a8a8;white-space:normal}',
          '.ai-idp-note.is-error::before{display:none}',
          '.ai-idp-retry{border:none;background:none;color:var(--dsw-alias-state-business-primary,#82adf2);font:inherit;font-size:11px;line-height:1.4;cursor:pointer;padding:2px 5px;border-radius:4px;white-space:nowrap}',
          '.ai-idp-retry:hover{text-decoration:underline}',
          '.ai-idp-retry:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#82adf2);outline-offset:1px}',
          '.ai-idp-retry:disabled{opacity:.5;cursor:default}',
          '.ai-idp-pop{position:fixed;z-index:1000;box-sizing:border-box;width:min(380px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;padding:0;border:1px solid rgba(151,181,215,.17);border-radius:14px;background:rgba(15,24,34,.975);box-shadow:0 26px 80px rgba(0,0,0,.52),0 3px 12px rgba(0,0,0,.24),inset 0 1px 0 rgba(255,255,255,.035);backdrop-filter:blur(24px);color:#d5e0e9;font-family:"Segoe UI","Microsoft YaHei UI","Microsoft YaHei","PingFang SC",sans-serif;font-size:12px;line-height:1.4;text-align:left;margin:0;animation:ai-idp-pop-in .13s ease-out;scrollbar-width:thin;scrollbar-color:#2b3a49 transparent}',
          '.ai-idp-pop *{box-sizing:border-box}',
          '.ai-idp-pop button{font:inherit;color:inherit;border:0;background:none;cursor:pointer;-webkit-tap-highlight-color:transparent;text-align:left}',
          '.ai-idp-pop button:disabled{cursor:default}',
          '.ai-idp-pop :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#82adf2);outline-offset:-2px}',
          '@keyframes ai-idp-pop-in{from{opacity:0;transform:translateY(-4px) scale(.99)}to{opacity:1;transform:none}}',
          '.ai-idp-header{display:flex;align-items:flex-start;gap:9px;padding:16px 15px 10px}',
          '.ai-idp-heading{flex:1;min-width:0}',
          '.ai-idp-title{font-size:13.5px;font-weight:600;color:#e8f0f7;letter-spacing:-.1px}',
          '.ai-idp-subtitle{margin-top:4px;color:#6f8294;font-size:10.5px;line-height:1.5}',
          '.ai-idp-badge{display:inline-flex;align-items:center;height:21px;padding:0 7px;border:1px solid rgba(157,181,205,.12);border-radius:6px;color:#8298ad;background:rgba(130,160,190,.05);font-size:9.5px;white-space:nowrap}',
          '.ai-idp-back{margin:-3px 0 0 -5px;width:26px;height:26px;display:inline-flex;align-items:center;justify-content:center;border-radius:6px;color:#92a9bf;flex:none}',
          '.ai-idp-back:hover{background:rgba(145,174,205,.08);color:#dbe5ee}',
          '.ai-idp-group{padding:8px 13px 5px;color:#5f7285;font-size:9.5px;font-weight:600;letter-spacing:.75px}',
          '.ai-idp-sep{height:1px;margin:7px 12px;background:rgba(157,181,205,.105)}',
          '.ai-idp-item{position:relative;display:flex;align-items:center;gap:10px;width:calc(100% - 12px);min-height:45px;margin:2px 6px;padding:7px 9px;border-radius:9px;color:#d5e0e9;transition:background .12s}',
          '.ai-idp-item:hover:not(:disabled){background:rgba(145,174,205,.075)}',
          '.ai-idp-item[aria-checked="true"]{background:rgba(108,151,214,.085)}',
          '.ai-idp-item[aria-checked="true"] .ai-idp-item-title{color:#e6f0fc}',
          '.ai-idp-item:disabled,.ai-idp-item[aria-disabled="true"]{opacity:.5}',
          '.ai-idp-avatar,.ai-idp-item-icon{width:29px;height:29px;flex:0 0 auto;display:grid;place-items:center;border:1px solid rgba(148,177,207,.11);border-radius:8px;background:rgba(133,164,196,.065);color:#92a9bf;font-size:11px;font-weight:550}',
          '.ai-idp-avatar{border-radius:8px}',
          '.ai-idp-body{flex:1;min-width:0}',
          '.ai-idp-line{display:flex;align-items:center;gap:7px;min-width:0}',
          '.ai-idp-item-title{font-size:12px;font-weight:520;line-height:1.35;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.ai-idp-desc{margin-top:3px;color:#6d8092;font-size:10px;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.ai-idp-pack-desc{white-space:normal;overflow:visible;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}',
          '.ai-idp-pack-cur{max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px}',
          '.ai-idp-trail{flex:0 0 auto;display:flex;align-items:center;gap:6px;color:#617589}',
          '.ai-idp-check{color:#8db8f3}',
          '.ai-idp-tag{color:#7896b5;font-size:9px;padding:2px 5px;border:1px solid rgba(126,160,195,.12);border-radius:4px;white-space:nowrap}',
          '.ai-idp-tag.is-warn{color:#e2a5a5;border-color:rgba(231,123,123,.3)}',
          '.ai-idp-footer{display:flex;align-items:flex-start;gap:7px;margin-top:8px;padding:10px 16px 13px;border-top:1px solid rgba(157,181,205,.105);color:#5e7183;font-size:9.5px;line-height:1.55}',
          '.ai-idp-footer .ai-idp-icon{margin-top:1px}',
          '.ai-idp-new{min-height:39px}',
          '.ai-idp-new .ai-idp-item-icon{width:26px;height:26px;border-style:dashed;background:transparent}',
          '.ai-idp-row{display:flex;align-items:center;gap:2px;width:calc(100% - 12px);margin:2px 6px}',
          '.ai-idp-row .ai-idp-item{flex:1;min-width:0;width:auto;margin:0}',
          '.ai-idp-edit{flex:none;height:27px;padding:0 8px;border:1px solid rgba(126,160,195,.14);border-radius:7px;color:#8aa3bc;font-size:10px;line-height:1.2;background:rgba(145,174,205,.03);white-space:nowrap}',
          '.ai-idp-edit:hover:not(:disabled){background:rgba(145,174,205,.1);color:#dbe5ee}',
          '.ai-idp-edit:disabled{opacity:.5}',
          '.ai-idp-textarea{display:block;width:100%;min-height:108px;max-height:240px;resize:vertical;padding:8px 10px;border:1px solid rgba(157,181,205,.18);border-radius:7px;outline:none;background:#0c151e;color:#e8eff6;font:inherit;font-size:11.5px;line-height:1.6;transition:border-color .15s,box-shadow .15s}',
          '.ai-idp-textarea::placeholder{color:#4e6173}',
          '.ai-idp-textarea:focus{border-color:rgba(126,166,229,.48);box-shadow:0 0 0 3px rgba(100,149,237,.07)}',
          '.ai-idp-textarea:disabled{opacity:.6}',
          '.ai-idp-saved{margin:2px 12px 8px;padding:8px 10px;border:1px solid rgba(126,168,229,.28);border-radius:8px;background:rgba(100,149,237,.08);color:#a9c6ee;font-size:10.5px;line-height:1.5;word-break:break-word}',
          '.ai-idp-alert{display:flex;gap:9px;align-items:flex-start;margin:6px 12px 6px;padding:10px 11px;border:1px solid rgba(231,123,123,.34);border-radius:10px;background:rgba(190,80,80,.1);color:#f3c1c1}',
          '.ai-idp-alert .ai-idp-icon{margin-top:1px;color:#f0a8a8}',
          '.ai-idp-alert-body{flex:1;min-width:0}',
          '.ai-idp-alert-title{font-size:11.5px;font-weight:600;color:#f6d0d0}',
          '.ai-idp-alert-detail{margin-top:3px;font-size:10.5px;line-height:1.55;color:#e0b0b0;word-break:break-word}',
          '.ai-idp-alert-action{margin-top:6px}',
          '.ai-idp-alert .ai-idp-retry{color:#ffd6d6;border:1px solid rgba(231,123,123,.4);padding:2px 8px}',
          '.ai-idp-empty{padding:22px 16px 20px;text-align:center;color:#6d8092;font-size:11px;line-height:1.6}',
          '.ai-idp-loading{padding:22px 16px;text-align:center;color:#6d8092;font-size:11px}',
          '.ai-idp-anchor{align-items:flex-start;min-height:58px;padding-top:9px;padding-bottom:9px}',
          '.ai-idp-anchor .ai-idp-avatar{margin-top:2px}',
          '.ai-idp-anchor-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.ai-idp-anchor-time{color:#607386;font-size:9px;white-space:nowrap;margin-top:2px}',
          '.ai-idp-anchor-meta{display:flex;align-items:center;gap:6px;margin-top:4px;color:#71869a;font-size:9.5px;min-width:0}',
          '.ai-idp-mini{display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:4px;background:rgba(108,151,214,.09);color:#8eacd0;white-space:nowrap}',
          '.ai-idp-anchor-reason{margin-top:4px;color:#a98a8a;font-size:9.5px;line-height:1.45}',
          '.ai-idp-anchor-tools{display:flex;flex-direction:column;gap:6px;padding:4px 8px 8px}',
          '.ai-idp-anchor-check{display:flex;align-items:center;gap:6px;color:#71869a;font-size:10px}',
          '.ai-idp-anchor-group-title{padding:6px 10px 2px;color:#8eacd0;font-size:10px;letter-spacing:.02em}',
          '.ai-idp-anchor-row{position:relative}',
          '.ai-idp-anchor-row.is-archived .ai-idp-anchor-title{opacity:.72}',
          '.ai-idp-anchor-more{position:absolute;top:6px;right:34px;min-width:22px;height:20px;border:0;border-radius:5px;background:transparent;color:#8eacd0;cursor:pointer;font:inherit}',
          '.ai-idp-anchor-more:focus-visible{outline:2px solid rgba(126,166,229,.6)}',
          '.ai-idp-anchor-menu{display:flex;flex-wrap:wrap;gap:6px;padding:4px 10px 8px 46px}',
          '.ai-idp-anchor-toast{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
          '.ai-idp-anchor-gist{margin-top:5px;color:#9fb0bf;font-size:10px;line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}',
          '.ai-idp-detail-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:4px 4px 6px}',
          '.ai-idp-detail-title{flex:1;min-width:0;color:#e8eff6;font-size:12.5px;font-weight:600;line-height:1.4;word-break:break-word}',
          '.ai-idp-detail-meta{display:flex;align-items:center;gap:6px;padding:0 4px 4px}',
          '.ai-idp-detail-gist{margin:4px 4px 8px;padding:9px 11px;border:1px solid rgba(157,181,205,.14);border-left:3px solid rgba(126,166,229,.5);border-radius:8px;background:rgba(145,174,205,.05);color:#c6d4e0;font-size:11px;line-height:1.6;word-break:break-word}',
          '.ai-idp-detail-trunks{display:flex;flex-direction:column;gap:7px;margin:2px 4px 8px}',
          '.ai-idp-detail-trunk{display:flex;gap:8px;align-items:flex-start;padding:7px 9px;border-radius:8px;background:rgba(145,174,205,.04)}',
          '.ai-idp-detail-trunk-role{flex:0 0 auto;color:#8eacd0;font-size:9px;margin-top:2px}',
          '.ai-idp-detail-trunk-user .ai-idp-detail-trunk-role{color:#9fc7b8}',
          '.ai-idp-detail-trunk-text{flex:1;min-width:0;color:#b9c7d3;font-size:10.5px;line-height:1.55;word-break:break-word}',
          '.ai-idp-detail-confirm{display:flex;align-items:center;gap:8px;margin:10px 4px 2px;padding:10px 11px;border:1px solid rgba(157,181,205,.16);border-radius:8px;color:#c6d4e0;font-size:11px;cursor:pointer}',
          '.ai-idp-detail-confirm input{margin:0}',
          '.ai-idp-detail .ai-idp-detail-head{margin-top:8px}',
          '.ai-idp-form{padding:2px 15px 14px;margin:0}',
          '.ai-idp-field{display:block;margin-top:11px}',
          '.ai-idp-field-label{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;color:#91a2b2;font-size:10.5px}',
          '.ai-idp-field-label span:last-child{color:#536678;font-size:9px}',
          '.ai-idp-input{display:block;width:100%;height:35px;padding:0 10px;border:1px solid rgba(157,181,205,.18);border-radius:7px;outline:none;background:#0c151e;color:#e8eff6;font:inherit;font-size:11.5px;transition:border-color .15s,box-shadow .15s}',
          '.ai-idp-input::placeholder{color:#4e6173}',
          '.ai-idp-input:focus{border-color:rgba(126,166,229,.48);box-shadow:0 0 0 3px rgba(100,149,237,.07)}',
          '.ai-idp-input[aria-invalid="true"]{border-color:rgba(231,123,123,.6)}',
          '.ai-idp-note-ok{margin:2px 8px 6px;color:#8fe3a4;font-size:10.5px}.ai-idp-charcount.is-error{color:#f3c1c1}.ai-idp-pack-row{justify-content:space-between}.ai-idp-block{padding:8px;border:1px solid rgba(157,181,205,.12);border-radius:8px}',
          '.ai-idp-hint{margin-top:5px;color:#536678;font-size:9px;line-height:1.45}',
          '.ai-idp-formerr{margin:10px 0 0;padding:8px 10px;border:1px solid rgba(231,123,123,.34);border-radius:8px;background:rgba(190,80,80,.1);color:#f3c1c1;font-size:10.5px;line-height:1.55;word-break:break-word}',
          '.ai-idp-actions{display:flex;justify-content:flex-end;gap:7px;margin-top:16px}',
          '.ai-idp-btn{height:31px;padding:0 13px;border-radius:7px;border:1px solid rgba(157,181,205,.18);color:#a9b8c6;font:inherit;font-size:11px;background:rgba(145,174,205,.04)}',
          '.ai-idp-btn:hover:not(:disabled){background:rgba(145,174,205,.09);color:#dbe5ee}',
          '.ai-idp-btn:disabled{opacity:.5}',
          '.ai-idp-btn-primary{border-color:#7da9e8;background:#83ade9;color:#0a1420;font-weight:600}',
          '.ai-idp-btn-primary:hover:not(:disabled){background:#9abbef;color:#0a1420}',
          '.ai-idp-btn-danger{border-color:rgba(231,123,123,.5);background:rgba(190,80,80,.22);color:#f3c1c1}',
          '.ai-idp-btn-danger:hover:not(:disabled){background:rgba(190,80,80,.34);color:#fadada}',
          '.ai-idp-confirm{margin:2px 12px 8px;padding:10px 11px;border:1px solid rgba(231,123,123,.34);border-radius:10px;background:rgba(190,80,80,.1);display:flex;flex-direction:column;gap:8px}',
          '.ai-idp-confirm-text{color:#f3c1c1;font-size:11px;line-height:1.5}',
          '.ai-idp-confirm .ai-idp-trail{justify-content:flex-end}',
          '.ai-idp-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}',
          '.ai-idp-prop-open{display:flex;align-items:center;justify-content:space-between;width:100%;margin-top:11px;text-align:left}',
          '.ai-idp-prop-badge{display:inline-block;min-width:16px;padding:0 5px;margin-left:6px;border-radius:8px;background:#83ade9;color:#0a1420;font-size:9.5px;font-weight:600;line-height:16px;text-align:center}',
          '.ai-idp-prop-list{display:flex;flex-direction:column;gap:6px;margin:8px 0 0;padding:0 8px;list-style:none}',
          '.ai-idp-prop-row{display:block;width:100%;padding:8px 10px;border:1px solid rgba(157,181,205,.14);border-radius:8px;background:rgba(145,174,205,.03);color:#c9d6e2;font:inherit;font-size:11px;text-align:left}',
          '.ai-idp-prop-row:hover:not(:disabled){background:rgba(145,174,205,.08)}',
          '.ai-idp-prop-meta{display:flex;flex-wrap:wrap;gap:4px 10px;color:#7f93a6;font-size:9.5px;line-height:1.5}',
          '.ai-idp-prop-reason{margin-top:3px;color:#a9b8c6;font-size:10.5px;line-height:1.5;word-break:break-word}',
          '.ai-idp-prop-tag{padding:0 6px;border-radius:6px;border:1px solid rgba(231,123,123,.4);color:#f3c1c1;font-size:9px}',
          '.ai-idp-prop-panes{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px}',
          '.ai-idp-prop-pane{min-width:0}.ai-idp-prop-pane-title{margin-bottom:4px;color:#91a2b2;font-size:10px}',
          '.ai-idp-prop-text{margin:0;max-height:200px;overflow:auto;padding:7px 9px;border:1px solid rgba(157,181,205,.14);border-radius:7px;background:#0c151e;color:#e8eff6;font:inherit;font-size:10.5px;line-height:1.55;white-space:pre-wrap;word-break:break-word}',
          '.ai-idp-prop-section{margin-top:10px;font-size:10.5px;color:#a9b8c6;line-height:1.55;word-break:break-word}.ai-idp-prop-section ul{margin:4px 0 0;padding-left:16px}',
          '.ai-idp-prop-ok{color:#8fe3a4}.ai-idp-prop-warn{color:#f0c987}',
          '.ai-idp-prop-tabs{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:11px}',
          '.ai-idp-prop-tabs .ai-idp-prop-open{margin-top:0;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
          '.ai-idp-review-tabs{display:flex;gap:6px;margin:0 0 8px}',
          '.ai-idp-review-tab{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 10px;border-radius:7px;border:1px solid rgba(157,181,205,.14);color:#8fa1b3;font:inherit;font-size:10.5px;background:transparent}',
          '.ai-idp-review-tab.is-active{border-color:rgba(126,166,229,.45);background:rgba(100,149,237,.12);color:#dbe5ee}',
          '.ai-idp-tab-count{display:inline-block;min-width:14px;padding:0 4px;border-radius:7px;background:rgba(131,173,233,.25);color:#bcd3f2;font-size:9px;line-height:14px;text-align:center}',
          '.ai-idp-cand-list{display:flex;flex-direction:column;gap:8px;margin:8px 0 0;padding:0 8px;list-style:none}',
          '.ai-idp-cand-row{padding:9px 10px;border:1px solid rgba(157,181,205,.14);border-radius:8px;background:rgba(145,174,205,.03);color:#c9d6e2;font-size:11px}',
          '.ai-idp-cand-head{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px}',
          '.ai-idp-cand-kind{display:inline-block;padding:0 6px;border-radius:6px;font-size:9.5px;font-weight:600;line-height:16px}',
          '.ai-idp-cand-kind-memory{background:rgba(131,173,233,.18);color:#a9c8f0}',
          '.ai-idp-cand-kind-soul{background:rgba(214,168,240,.18);color:#d9b6ee}',
          '.ai-idp-cand-text{margin-top:4px;color:#e2ebf3;font-size:11px;line-height:1.55;white-space:pre-wrap;word-break:break-word}',
          '.ai-idp-cand-ev{margin:6px 0 0;padding-left:16px;color:#a9b8c6;font-size:10.5px;line-height:1.55;word-break:break-word}',
          '.ai-idp-cand-row .ai-idp-actions{margin-top:8px;justify-content:flex-start}',
          '.ai-idp-cand-row .ai-idp-confirm{margin:8px 0 0}',
          '@media (prefers-reduced-motion: reduce){.ai-idp-pop{animation:none}.ai-idp-chip,.ai-idp-item{transition:none}}',
          '.ai-idp-pop-embedded{position:static;z-index:auto;width:100%;max-width:100%;max-height:none;overflow:visible;border:0;border-radius:0;background:transparent;box-shadow:none;backdrop-filter:none;animation:none}',
          '.ai-idp-page-empty{padding:28px 20px;text-align:center;color:#8fa1b3;font-size:12px;line-height:1.6}',
          '.ai-idp-soul-tpl{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}',
          '.ai-idp-soul-tpl .ai-idp-btn{padding:3px 9px;font-size:10px}',
          '.ai-idp-soul-diff{margin-top:8px;padding:8px 10px;border:1px solid rgba(157,181,205,.14);border-radius:7px;background:#0c151e;font-size:10.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word}',
          '.ai-idp-soul-same{color:#dbe7f5}.ai-idp-soul-del{color:#ff9a9a;text-decoration:line-through}.ai-idp-soul-add{color:#8fe3a4}',
        ].join('\n')

        function acquireStyle() {
          if (typeof document === 'undefined' || !document.head) return null
          var existing = document.getElementById(STYLE_ID)
          if (existing) {
            existing.setAttribute('data-ai-idp-refs', String(Number(existing.getAttribute('data-ai-idp-refs') || '0') + 1))
            return existing
          }
          var el = document.createElement('style')
          el.id = STYLE_ID
          el.setAttribute('data-ai-idp-refs', '1')
          el.textContent = CSS
          document.head.appendChild(el)
          return el
        }

        function releaseStyle() {
          if (typeof document === 'undefined') return
          var el = document.getElementById(STYLE_ID)
          if (!el) return
          var left = Number(el.getAttribute('data-ai-idp-refs') || '1') - 1
          if (left <= 0) {
            if (el.parentNode) el.parentNode.removeChild(el)
          } else {
            el.setAttribute('data-ai-idp-refs', String(left))
          }
        }

        // ------------------------------------------------------------------
        // RPC
        // ------------------------------------------------------------------
        var EMPTY_PROP = { id: null, listStatus: 'idle', openCount: null, list: [], listError: null, detail: null, detailStatus: 'idle', detailError: null, note: '', confirming: null, busy: false, decideError: null, notice: '' }
        // v0.7.0: 记忆 / 灵魂候选 review state. Mirrors the locale `candidate`
        // subtree so the i18n keys shipped in dsh/locale stay real (the DSH
        // client bundle has no locale loader, so zh strings live here too).
        var CANDIDATE_TEXT = {
          tab: '记忆候选',
          empty: '暂无待审候选',
          loading: '正在读取待审候选…',
          accept: '接受',
          reject: '拒绝',
          noProvider: '未配置 provider',
          verifiedTranscript: '已核对·会话原文',
          verifiedMemory: '已核对·记忆库',
          unverified: '未核实',
          confirmAccept: '确认接受',
          confirmReject: '确认拒绝',
        }
        var EMPTY_CAND = { id: null, status: 'idle', openCount: null, list: [], error: null, memoryProviderAvailable: true, confirming: null, busy: false, decideError: null, notice: '' }

        function evidenceLabel(ev) {
          if (!ev || ev.verified !== true) return CANDIDATE_TEXT.unverified
          return ev.source === 'transcript' ? CANDIDATE_TEXT.verifiedTranscript : CANDIDATE_TEXT.verifiedMemory
        }

        function candidateKindLabel(kind) {
          if (kind === 'memory') return '记忆'
          if (kind === 'soul') return '灵魂'
          return kind ? String(kind) : '未知'
        }

        function candidateErrorDetail(err) {
          if (err && err.code === 'SESSION_IDENTITY_LOCKED' && err.message && /候选|不一致/.test(String(err.message))) {
            return String(err.message)
          }
          return errorDetail(err)
        }

        function proposalTime(at) {
          return typeof at === 'string' ? at.replace('T', ' ').slice(0, 16) : ''
        }

        function rpcCall(rpc, endpoint, payload, signal) {
          if (!rpc || typeof rpc.call !== 'function') {
            return Promise.resolve({
              ok: false,
              error: { code: 'STATE_IO_ERROR', message: '身份服务不可用', details: { field: 'request' } },
            })
          }
          return Promise.resolve()
            .then(function () { return rpc.call(RPC_CHANNEL, endpoint, payload, signal) })
            .then(function (res) {
              if (!res || typeof res !== 'object' || typeof res.ok !== 'boolean') {
                return { ok: false, error: { code: 'STATE_IO_ERROR', message: '身份服务返回了无法识别的结果', details: { field: 'request' } } }
              }
              if (!res.ok && (!res.error || typeof res.error !== 'object')) {
                return { ok: false, error: { code: 'STATE_IO_ERROR', message: '身份服务返回了无法识别的错误', details: { field: 'request' } } }
              }
              return res
            })
            .catch(function (e) {
              if (e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))) {
                return { ok: false, aborted: true, error: { code: 'STATE_IO_ERROR', message: '请求已取消', details: { field: 'request' } } }
              }
              return { ok: false, error: { code: 'STATE_IO_ERROR', message: String((e && e.message) || e || '请求失败'), details: { field: 'request' } } }
            })
        }

        function isAbortError(e) {
          return !!e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))
        }

        // ------------------------------------------------------------------
        // Alert block
        // ------------------------------------------------------------------
        function AlertBlock(props) {
          var err = props.error
          if (!err) return null
          var title = errorTitle(err)
          var detail = errorDetail(err)
          return h(
            'div',
            { className: 'ai-idp-alert', role: 'alert', 'aria-live': 'assertive', 'aria-atomic': 'true' },
            h(Icon, { name: 'warn', size: 15 }),
            h(
              'div',
              { className: 'ai-idp-alert-body' },
              h('div', { className: 'ai-idp-alert-title' }, title),
              h('div', { className: 'ai-idp-alert-detail' }, detail),
              err.retryable || err.code === 'STATE_IO_ERROR' || props.allowRetry
                ? h(
                    'div',
                    { className: 'ai-idp-alert-action' },
                    h(
                      'button',
                      { type: 'button', className: 'ai-idp-retry', disabled: props.busy, onClick: props.onRetry },
                      props.busy ? '读取中…' : '重新读取'
                    )
                  )
                : null
            )
          )
        }

        // ------------------------------------------------------------------
        // Picker component
        // ------------------------------------------------------------------
        function IdentityPicker(props) {
          var sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
          var rpc = props && props.rpc
          // v1.2.3: embedded=true 时以内联面板方式挂在 DSH 设置页（settings.section），
          // 初始即打开 settings 视图、不渲染齿轮 wrapper，关闭面板退回 settings 而非收起。
          var embedded = !!(props && props.embedded)

          var snapState = useState({ status: 'loading', data: null, error: null })
          var snap = snapState[0]
          var setSnap = snapState[1]
          var uiState = useState(embedded
            ? { open: true, view: 'settings', busy: null, saveError: null, notice: '', creating: false, formErr: null, savedNotice: '' }
            : { open: false, view: 'main', busy: null, saveError: null, notice: '', creating: false, formErr: null, savedNotice: '' })
          var ui = uiState[0]
          var setUi = uiState[1]
          var posState = useState({ left: 12, top: 12, width: 380 })
          var pos = posState[0]
          var setPos = posState[1]
          var formState = useState({ slug: '', name: '', bio: '', definition: '' })
          var form = formState[0]
          var setForm = formState[1]
          var editState = useState({ id: null, name: '', definition: '', version: 0, error: null })
          // v0.4.4: identity deletion confirmation view state. UI never sends force.
          var deleteState = useState({ id: null, name: '', preview: null, loading: false, error: null, checked: false, busy: false })
          var deleteUi = deleteState[0], setDeleteUi = deleteState[1]
          var edit = editState[0]
          var setEdit = editState[1]
          // D4b: pending definition proposals for the identity open in the editor.
          var propState = useState(EMPTY_PROP)
          var prop = propState[0]
          var setProp = propState[1]
          // v0.7.0: memory / soul candidates for the identity open in the editor.
          var candState = useState(EMPTY_CAND)
          var cand = candState[0]
          var setCand = candState[1]
          // v1.2.2: 候选整理 settings (自动蒸馏开关 / 手动整理 / kinds)。Host 持有真实 distill 配置。
          var distState = useState({ settings: null, status: 'idle', error: null, saving: false, notice: '', running: false, runNotice: '', runError: null })
          var distUi = distState[0]
          var setDistUi = distState[1]
          // P4-D3.2: persona pack manager (list + form) state.
          var packMgrState = useState({ status: 'idle', list: null, error: null, notice: '', confirming: null })
          var packMgr = packMgrState[0]
          var setPackMgr = packMgrState[1]
          var packFormState = useState({ mode: 'create', slug: '', name: '', description: '', blocks: [{ file: '00-main.md', text: '' }], error: null, busy: false, loading: false })
          var packForm = packFormState[0]
          var setPackForm = packFormState[1]
          // v0.4.2: 接续旧对话列表 UI state (search / archived filter / row menu / toast).
          // v0.4.3: detail = anchor detail view {anchorId,status,data,error}; detailChecked = the explicit confirm checkbox.
          var anchorUiState = useState({ query: '', includeArchived: false, menuFor: null, busyId: null, error: null, toast: null, detail: null, detailChecked: false })
          var anchorState = anchorUiState[0]
          var setAnchorState = anchorUiState[1]

          var mountedRef = useRef(true)
          var abortRef = useRef(null)
          var seqRef = useRef(0)
          var rootRef = useRef(null)
          var chipRef = useRef(null)
          var popRef = useRef(null)
          var viewRef = useRef(null)
          var openRef = useRef(false)
          var snapRef = useRef(snap)
          var retryRef = useRef(null)
          var firstWsRef = useRef(true)
          var firstViewRef = useRef(true)
          openRef.current = ui.open

          // Best-effort send-phase signal from the official InputState snapshot.
          var inputPhase
          try {
            inputPhase = typeof props.useInput === 'function' ? props.useInput(function (s) { return s && s.phase }) : undefined
          } catch (ignoredInput) {
            inputPhase = undefined
          }
          var sending = !!inputPhase && inputPhase !== 'plain'

          // Workspace snapshot subscription (optional; props may be absent in tests).
          var wsSnap
          try {
            wsSnap = typeof props.useWorkspaces === 'function' ? props.useWorkspaces(function (s) { return s }) : undefined
          } catch (ignoredWs) {
            wsSnap = undefined
          }
          var wsSnapRef = useRef(wsSnap)
          wsSnapRef.current = wsSnap
          // v0.4.3 hotfix2: keep the latest rpc in a ref so doFetch's identity
          // only depends on sessionId (stable across re-renders).
          var rpcRef = useRef(rpc)
          rpcRef.current = rpc

          useEffect(
            function () {
              mountedRef.current = true
              acquireStyle()
              return function () {
                mountedRef.current = false
                seqRef.current++
                if (abortRef.current) {
                  try { abortRef.current.abort() } catch (ignored) { /* noop */ }
                  abortRef.current = null
                }
                releaseStyle()
              }
            },
            []
          )

          var doFetch = useCallback(
            function (showLoading) {
              if (!sessionId) return Promise.resolve(null)
              seqRef.current++
              var mySeq = seqRef.current
              if (abortRef.current) {
                try { abortRef.current.abort() } catch (ignored) { /* noop */ }
              }
              var ac = typeof AbortController === 'function' ? new AbortController() : null
              abortRef.current = ac
              if (showLoading) {
                var seed = seedForSession(sessionId, wsSnapRef.current)
                if (seed) setSnap({ status: 'ready', data: seed, error: null })
                else setSnap(function (prev) {
                  // v0.4.4: never downgrade a usable (cached/seed) frame to loading.
                  if (prev && prev.status === 'ready' && prev.data) return prev
                  if (cachedState(sessionId)) return prev
                  return { status: 'loading', data: prev.data, error: null }
                })
              }
              return rpcCall(rpcRef.current, 'state', { sessionId: sessionId }, ac ? ac.signal : undefined).then(function (res) {
                if (!mountedRef.current || mySeq !== seqRef.current) return res
                if (res.ok) {
                  rememberCatalog(res.value)
                  rememberState(sessionId, res.value)
                  setSnap({ status: 'ready', data: res.value, error: null })
                } else if (!res.aborted) {
                  setSnap(function (prev) { return { status: 'error', data: prev.data, error: res.error } })
                }
                return res
              })
            },
            [sessionId]
          )

          // Initial load + reload whenever the bound session changes.
          useEffect(
            function () {
              if (!sessionId) return
              if (!embedded) setUi(function (u) { return { open: false, view: 'main', busy: null, saveError: null, notice: '', creating: false, formErr: null, savedNotice: '' } })
              // v0.4.4: first frame from the shared per-session state cache (or
              // the workspace catalog seed); a background refresh always follows.
              var cached = cachedState(sessionId)
              if (cached) {
                rememberCatalog(cached)
                setSnap({ status: 'ready', data: cached, error: null })
              } else {
                var seed = seedForSession(sessionId, wsSnapRef.current)
                if (seed) setSnap({ status: 'ready', data: seed, error: null })
              }
              doFetch(true)
            },
            [sessionId, doFetch]
          )

          // v0.4.3 hotfix2: workspace snapshot changes only seed the local
          // display cache. They never refetch state (a workspace with a live
          // tool-call stream changes on every event and used to refill the
          // whole state on each change). The initial load above owns fetching.
          useEffect(
            function () {
              if (!sessionId) return
              var seed = seedForSession(sessionId, wsSnap)
              if (seed) setSnap(function (prev) { return prev.status === 'loading' ? { status: 'ready', data: seed, error: null } : prev })
              if (firstWsRef.current) {
                firstWsRef.current = false
              }
            },
            [wsSnap, sessionId]
          )

          // Refresh on focus / visibility while the popover is open (stale guard).
          useEffect(
            function () {
              if (typeof window === 'undefined' || !window.addEventListener) return undefined
              function onFocus() {
                if (openRef.current) doFetch(false)
              }
              function onVis() {
                if (typeof document !== 'undefined' && document.visibilityState === 'visible' && openRef.current) doFetch(false)
              }
              window.addEventListener('focus', onFocus)
              if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis)
              return function () {
                window.removeEventListener('focus', onFocus)
                if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis)
              }
            },
            [doFetch]
          )

          // Close on outside pointerdown / scroll / resize while open.
          useEffect(
            function () {
              if (!ui.open || embedded || typeof document === 'undefined') return undefined
              function onDown(e) {
                var t = e && e.target
                if (popRef.current && t && popRef.current.contains(t)) return
                if (rootRef.current && t && rootRef.current.contains(t)) return
                setUi(function (u) { return u.open ? Object.assign({}, u, { open: false, view: 'main', busy: null }) : u })
              }
              function onScroll(e) {
                var t = e && e.target
                if (popRef.current && t && t !== document && t !== window && typeof t.nodeType === 'number' && popRef.current.contains(t)) return
                setUi(function (u) { return u.open ? Object.assign({}, u, { open: false, view: 'main', busy: null }) : u })
              }
              function onResize() {
                setUi(function (u) { return u.open ? Object.assign({}, u, { open: false, view: 'main', busy: null }) : u })
              }
              document.addEventListener('mousedown', onDown, true)
              document.addEventListener('touchstart', onDown, true)
              if (window.addEventListener) {
                window.addEventListener('scroll', onScroll, true)
                window.addEventListener('resize', onResize)
              }
              return function () {
                document.removeEventListener('mousedown', onDown, true)
                document.removeEventListener('touchstart', onDown, true)
                if (window.removeEventListener) {
                  window.removeEventListener('scroll', onScroll, true)
                  window.removeEventListener('resize', onResize)
                }
              }
            },
            [ui.open]
          )

          // Position the portal after open / whenever its content changes.
          useEffect(
            function () {
              if (!ui.open || typeof window === 'undefined') return
              var chip = chipRef.current
              var pop = popRef.current
              if (!chip || typeof chip.getBoundingClientRect !== 'function') return
              var rect = chip.getBoundingClientRect()
              var height = pop && pop.scrollHeight ? Math.min(pop.offsetHeight || pop.scrollHeight, window.innerHeight - 24) : 0
              setPos(computePos(rect, height, window.innerWidth, window.innerHeight))
            },
            [
              ui.open,
              ui.view,
              snap.status,
              ui.saveError,
              recapKey(snap.data),
              packMgr.status,
              packMgr.list,
              packForm.mode,
              packForm.loading,
              packForm.blocks.length,
              packForm.error,
              ui.notice,
              ui.formErr,
              edit,
              deleteUi,
              prop,
              anchorState,
              packMgr.error,
              packMgr.notice,
              packMgr.confirming,
              packForm.name,
              packForm.description,
              packForm.slug,
              ui.creating,
            ]
          )

          // Focus enters the popover: first enabled option (or first focusable control).
          useEffect(
            function () {
              if (!ui.open) {
                firstViewRef.current = true
                return
              }
              var pop = popRef.current
              if (!pop) return
              var viewKey = ui.view + '|' + snap.status
              if (firstViewRef.current || viewRef.current !== viewKey) {
                firstViewRef.current = false
                viewRef.current = viewKey
                var target = null
                try {
                  if (ui.view === 'edit') target = pop.querySelector('textarea:not([disabled])')
                  target =
                    target ||
                    pop.querySelector('button[role="menuitemradio"]:not([disabled]):not([aria-disabled="true"])') ||
                    pop.querySelector('button[role="menuitem"]:not([disabled])') ||
                    pop.querySelector('input:not([disabled])') ||
                    pop.querySelector('button:not([disabled])')
                } catch (ignored) {
                  target = null
                }
                if (target && typeof target.focus === 'function') {
                  try { target.focus({ preventScroll: true }) } catch (ignored) { target.focus() }
                }
              }
            },
            [ui.open, ui.view, snap.status]
          )

          function focusChip() {
            var chip = chipRef.current
            if (chip && typeof chip.focus === 'function') {
              try { chip.focus({ preventScroll: true }) } catch (ignored) { chip.focus() }
            }
          }

          function closePopover(returnFocus) {
            if (embedded) {
              setUi(function (u) { return Object.assign({}, u, { view: 'settings', busy: null, saveError: null, formErr: null }) })
              return
            }
            setUi(function (u) { return Object.assign({}, u, { open: false, view: 'main', busy: null, saveError: null, formErr: null }) })
            if (returnFocus) focusChip()
          }

          function openPopover(startView) {
            if (!sessionId || props.__locked) return
            if (sending) return
            var chip = chipRef.current
            var rect = chip && typeof chip.getBoundingClientRect === 'function' ? chip.getBoundingClientRect() : { left: 12, right: 100, top: 12, bottom: 40 }
            var pop = popRef.current
            var height = pop && pop.offsetHeight ? pop.offsetHeight : 0
            setPos(computePos(rect, height, typeof window !== 'undefined' ? window.innerWidth : 1280, typeof window !== 'undefined' ? window.innerHeight : 800))
            setUi(function (u) { return Object.assign({}, u, { open: true, view: startView || 'main', busy: null, saveError: null, creating: false, formErr: null, notice: '', savedNotice: '' }) })
            retryRef.current = null
            doFetch(false)
          }

          function announce(text) {
            setUi(function (u) { return Object.assign({}, u, { notice: text }) })
          }

          function applyNewState(value, successText) {
            rememberCatalog(value)
            rememberState(sessionId, value)
            setSnap({ status: 'ready', data: value, error: null })
            var stillBad = !!(value && value.selection && value.selection.error)
            var locked = !!(value && value.selection && value.selection.locked)
            if (stillBad && !locked) {
              // Keep the popover open so the new selection state (and the
              // alert explaining why it is rejected) is visible right away.
              setUi(function (u) { return Object.assign({}, u, { busy: null, saveError: null, creating: false, notice: '' }) })
              return
            }
            setUi(function (u) {
              return Object.assign({}, u, { busy: null, saveError: null, creating: false, formErr: null, open: false, view: 'main', notice: locked ? '身份选择已锁定' : successText })
            })
            focusChip()
          }

          function selectChoice(choice, successText) {
            if (ui.busy || sending || !sessionId) return
            retryRef.current = null
            seqRef.current++
            var mySeq = seqRef.current
            if (abortRef.current) {
              try { abortRef.current.abort() } catch (ignored) { /* noop */ }
            }
            var ac = typeof AbortController === 'function' ? new AbortController() : null
            abortRef.current = ac
            setUi(function (u) { return Object.assign({}, u, { busy: 'save', saveError: null, notice: '', formErr: null }) })
            rpcCall(rpc, 'select', { sessionId: sessionId, choice: choice }, ac ? ac.signal : undefined).then(function (res) {
              if (!mountedRef.current || mySeq !== seqRef.current) return
              if (res.ok) {
                applyNewState(res.value, successText)
              } else if (!res.aborted) {
                // Keep the failed choice retryable and restore the picker to
                // the pre-selection Host state (never show a fake selection).
                retryRef.current = function () { selectChoice(choice, successText) }
                setUi(function (u) { return Object.assign({}, u, { busy: null, saveError: res.error }) })
                doFetch(false)
              } else {
                setUi(function (u) { return Object.assign({}, u, { busy: null }) })
              }
            })
          }

          // P4-D3b: back to the main identity menu (stack pop inside the popover).
          function goMainMenu() {
            retryRef.current = null
            setUi(function (u) { return Object.assign({}, u, { view: 'main', saveError: null, formErr: null, savedNotice: '' }) })
          }

          // P4-D3b: persona pack picker (same popover, stack view = 'persona').
          function openPersona() {
            if (ui.busy || sending) return
            retryRef.current = null
            setUi(function (u) { return Object.assign({}, u, { view: 'persona', formErr: null, saveError: null, savedNotice: '' }) })
          }

          function selectPack(choice, pack) {
            if (ui.busy || sending) return
            var payload = { mode: 'identity', identityId: choice.identityId, personaPack: pack.slug }
            if (choice.anchorId) payload.anchorId = choice.anchorId
            selectChoice(payload, '已选择人格包：' + packDisplayName(pack, pack.slug))
          }

          // ----------------------------------------------------------------
          // P4-D3.2: persona pack manager (list / create / edit). All writes
          // go through the Host; the Client never touches files.
          // ----------------------------------------------------------------
          function mgrIdentityId() {
            var c = effectivePackChoice(snap.data)
            return c ? c.identityId : null
          }

          function goBack() {
            if (ui.view === 'anchorDetail') {
              closeAnchorDetail()
            } else if (ui.view === 'proposalDetail') {
              backToProposalList()
            } else if (ui.view === 'proposals') {
              backToEditFromProposals()
            } else if (ui.view === 'candidates') {
              backToEditFromCandidates()
            } else if (ui.view === 'packform') {
              if (packForm.busy) return
              setUi(function (u) { return Object.assign({}, u, { view: 'packs' }) })
            } else if (ui.view === 'packs') {
              setUi(function (u) { return Object.assign({}, u, { view: 'settings' }) })
            } else if (ui.view === 'manageIdentities' || ui.view === 'consolidate') {
              setUi(function (u) { return Object.assign({}, u, { view: 'settings' }) })
            } else if (ui.view === 'settings') {
              closePopover(true)
            } else if (ui.view === 'persona') {
              closePopover(true)
            } else if (ui.view !== 'main') {
              goMainMenu()
            } else {
              closePopover(true)
            }
          }

          function loadPackList(notice) {
            var id = mgrIdentityId()
            if (!id) return
            setPackMgr(function (m) { return { status: 'loading', list: m.list, error: null, notice: notice || '', confirming: null } })
            rpcCall(rpc, 'listPersonaPacks', { sessionId: sessionId, identityId: id }).then(function (res) {
              if (!mountedRef.current) return
              if (res.ok) setPackMgr({ status: 'ready', list: res.value, error: null, notice: notice || '', confirming: null })
              else if (!res.aborted) setPackMgr(function (m) { return { status: 'error', list: m.list, error: res.error, notice: '', confirming: null } })
            })
          }

          // P4-D3.4: two-step delete confirm (button -> inline confirm), then Host RPC.
          function confirmDeletePack(slug, name) {
            if (busy || sending) return
            setPackMgr(function (m) { return Object.assign({}, m, { confirming: { slug: slug, name: name, busy: false, error: null } }) })
          }

          function cancelDeletePack() {
            setPackMgr(function (m) { return Object.assign({}, m, { confirming: null }) })
          }

          function doDeletePack(slug) {
            if (busy || sending) return
            var id = mgrIdentityId()
            if (!id) return
            setPackMgr(function (m) { return Object.assign({}, m, { confirming: { slug: slug, name: m.confirming && m.confirming.name, busy: true, error: null } }) })
            rpcCall(rpc, 'deletePersonaPack', { sessionId: sessionId, identityId: id, slug: slug }).then(function (res) {
              if (!mountedRef.current) return
              if (res.ok) {
                var v = res.value || {}
                if (v.state) { rememberCatalog(v.state); rememberState(sessionId, v.state); setSnap({ status: 'ready', data: v.state, error: null }) }
                setPackMgr({ status: 'ready', list: v.list || null, error: null, notice: '已删除人格包', confirming: null })
              } else if (!res.aborted) {
                setPackMgr(function (m) { return Object.assign({}, m, { confirming: { slug: slug, name: m.confirming && m.confirming.name, busy: false, error: res.error } }) })
              } else {
                setPackMgr(function (m) { return Object.assign({}, m, { confirming: null }) })
              }
            })
          }

          function openManage() {
            if (ui.busy || sending || !mgrIdentityId()) return
            setUi(function (u) { return Object.assign({}, u, { view: 'packs', saveError: null, formErr: null }) })
            loadPackList('')
          }

          // ----------------------------------------------------------------
          // v1.2.2: 候选整理 (settings). 自动蒸馏开关 / 手动整理 / kinds。
          // Host 持有真实 distill 配置，Client 只读/只切换，不自行落盘。
          // ----------------------------------------------------------------
          function loadDistillSettings() {
            setDistUi(function (d) { return Object.assign({}, d, { status: 'loading', error: null }) })
            rpcCall(rpc, 'getDistillSettings', {}).then(function (res) {
              if (!mountedRef.current) return
              if (res && res.ok) {
                setDistUi({ settings: res.value, status: 'ready', error: null, saving: false, notice: '', running: false, runNotice: '', runError: null })
              } else if (res && !res.aborted) {
                setDistUi(function (d) { return Object.assign({}, d, { status: 'error', error: res.error }) })
              }
            })
          }

          function saveDistillSettings(mode, kinds) {
            if (distUi.saving || sending) return
            setDistUi(function (d) { return Object.assign({}, d, { saving: true, notice: '', error: null }) })
            rpcCall(rpc, 'setDistillSettings', { mode: mode, kinds: kinds }).then(function (res) {
              if (!mountedRef.current) return
              if (res && res.ok) {
                setDistUi({ settings: res.value, status: 'ready', error: null, saving: false, notice: '已保存整理设置', running: false, runNotice: '', runError: null })
              } else if (res && !res.aborted) {
                setDistUi(function (d) { return Object.assign({}, d, { saving: false, error: res.error }) })
              } else {
                setDistUi(function (d) { return Object.assign({}, d, { saving: false }) })
              }
            })
          }

          function runDistillNow() {
            if (distUi.running || sending || !sessionId) return
            setDistUi(function (d) { return Object.assign({}, d, { running: true, runNotice: '', runError: null }) })
            rpcCall(rpc, 'runDistillNow', { sessionId: sessionId }).then(function (res) {
              if (!mountedRef.current) return
              if (res && res.ok) {
                var v = res.value || {}
                var msg = v.ok ? '整理完成，可在待审列表查看新候选' : (v.reason || '本次没有新的候选')
                setDistUi(function (d) { return Object.assign({}, d, { running: false, runNotice: msg }) })
                if (edit.id) { loadCandidates(edit.id, true); loadProposals(edit.id, true) }
              } else if (res && !res.aborted) {
                setDistUi(function (d) { return Object.assign({}, d, { running: false, runError: res.error }) })
              } else {
                setDistUi(function (d) { return Object.assign({}, d, { running: false }) })
              }
            })
          }

          // 设置齿轮：打开设置视图并读 Host 的 distill 配置。
          function openSettings() {
            if (!sessionId || sending) return
            retryRef.current = null
            setUi(function (u) { return Object.assign({}, u, { open: true, view: 'settings', busy: null, saveError: null, creating: false, formErr: null, notice: '', savedNotice: '' }) })
            loadDistillSettings()
            doFetch(false)
          }

          // 候选整理：以当前生效身份为审阅对象（无生效身份则只给开关/手动整理）。
          function openConsolidatedReview() {
            var c = effectivePackChoice(snap.data)
            var id = c ? c.identityId : null
            if (id) {
              var item = findIdentityItem(snap.data, id)
              setEdit({
                id: id,
                name: item ? (item.name || id) : id,
                definition: item && typeof item.definition === 'string' ? item.definition : '',
                version: item && typeof item.definitionVersion === 'number' ? item.definitionVersion : 0,
                error: item && item.definitionError ? item.definitionError : null,
              })
              setProp(Object.assign({}, EMPTY_PROP, { id: id }))
              loadProposals(id, true)
              setCand(Object.assign({}, EMPTY_CAND, { id: id }))
              loadCandidates(id, true)
            }
            setUi(function (u) { return Object.assign({}, u, { view: 'consolidate', formErr: null, saveError: null, busy: null }) })
          }

          function openPackForm(slug) {
            if (!mgrIdentityId()) return
            if (!slug) {
              setPackForm({ mode: 'create', slug: '', name: '', description: '', blocks: [{ file: '00-main.md', text: '' }], error: null, busy: false, loading: false })
              setUi(function (u) { return Object.assign({}, u, { view: 'packform' }) })
              return
            }
            setPackForm({ mode: 'edit', slug: slug, name: '', description: '', blocks: [], error: null, busy: false, loading: true })
            setUi(function (u) { return Object.assign({}, u, { view: 'packform' }) })
            rpcCall(rpc, 'getPersonaPack', { sessionId: sessionId, identityId: mgrIdentityId(), personaPack: slug }).then(function (res) {
              if (!mountedRef.current) return
              if (res.ok) {
                var v = res.value || {}
                var blocks = (v.blocks || []).map(function (b) { return { file: String(b.file), text: String(b.text) } })
                if (!blocks.length) blocks = [{ file: '00-main.md', text: '' }]
                setPackForm({ mode: 'edit', slug: slug, name: v.name || '', description: v.description || '', blocks: blocks, error: null, busy: false, loading: false })
              } else if (!res.aborted) {
                setPackForm(function (f) { return Object.assign({}, f, { loading: false, error: res.error }) })
              }
            })
          }

          function patchPackForm(patch) {
            setPackForm(function (f) { return Object.assign({}, f, patch, { error: null }) })
          }

          function patchBlock(i, patch) {
            setPackForm(function (f) {
              var blocks = f.blocks.map(function (b, j) { return j === i ? Object.assign({}, b, patch) : b })
              return Object.assign({}, f, { blocks: blocks, error: null })
            })
          }

          function addBlock() {
            setPackForm(function (f) {
              var n = f.blocks.length + 1
              var name = (n < 10 ? '0' : '') + n + '-block.md'
              return Object.assign({}, f, { blocks: f.blocks.concat([{ file: name, text: '' }]), error: null })
            })
          }

          function removeBlock(i) {
            setPackForm(function (f) {
              if (f.blocks.length <= 1) return f
              return Object.assign({}, f, { blocks: f.blocks.filter(function (b, j) { return j !== i }), error: null })
            })
          }

          function moveBlock(i, dir) {
            setPackForm(function (f) {
              var j = i + dir
              if (j < 0 || j >= f.blocks.length) return f
              var blocks = f.blocks.slice()
              var tmp = blocks[i]; blocks[i] = blocks[j]; blocks[j] = tmp
              return Object.assign({}, f, { blocks: blocks, error: null })
            })
          }

          function submitPackForm(e) {
            if (e && e.preventDefault) e.preventDefault()
            if (packForm.busy || packForm.loading || sending) return
            var id = mgrIdentityId()
            if (!id) return
            var isEdit = packForm.mode === 'edit'
            var payload = {
              sessionId: sessionId,
              identityId: id,
              name: String(packForm.name || '').trim(),
              description: String(packForm.description || '').trim(),
              blocks: packForm.blocks.map(function (b) { return { file: String(b.file || '').trim(), text: String(b.text || '') } }),
            }
            if (isEdit) payload.slug = String(packForm.slug || '').trim()
            if (!payload.name) { setPackForm(function (f) { return Object.assign({}, f, { error: { code: 'INVALID_ARGS', message: '请填写人格包名称' } }) }); return }
            setPackForm(function (f) { return Object.assign({}, f, { busy: true, error: null }) })
            var call = isEdit
              ? rpcCall(rpc, 'updatePersonaPack', payload)
              : rpcCall(rpc, 'createPersonaPack', payload)
            call.then(function (res) {
              if (!mountedRef.current) return
              if (res.ok) {
                var v = res.value || {}
                if (v.state) { rememberCatalog(v.state); rememberState(sessionId, v.state); setSnap({ status: 'ready', data: v.state, error: null }) }
                setPackMgr({ status: 'ready', list: v.list || null, error: null, notice: (isEdit ? '已保存人格包：' : '已创建人格包：') + payload.name })
                setPackForm(function (f) { return Object.assign({}, f, { busy: false, error: null }) })
                setUi(function (u) { return Object.assign({}, u, { view: 'packs' }) })
              } else if (!res.aborted) {
                // Keep every input so the user can fix and resubmit.
                setPackForm(function (f) { return Object.assign({}, f, { busy: false, error: res.error }) })
              } else {
                setPackForm(function (f) { return Object.assign({}, f, { busy: false }) })
              }
            })
          }

          // ----------------------------------------------------------------
          // D1b: definition editing (reuses the same popover, view = 'edit')
          // ----------------------------------------------------------------
          function openEdit(it) {
            if (ui.busy || sending) return
            setEdit({
              id: it.id,
              name: it.name || it.id,
              definition: typeof it.definition === 'string' ? it.definition : '',
              version: typeof it.definitionVersion === 'number' ? it.definitionVersion : 0,
              error: it.definitionError || null,
            })
            setUi(function (u) { return Object.assign({}, u, { view: 'edit', formErr: null, saveError: null, busy: null, savedNotice: '', notice: '' }) })
            setProp(Object.assign({}, EMPTY_PROP, { id: it.id }))
            loadProposals(it.id, true)
            setCand(Object.assign({}, EMPTY_CAND, { id: it.id }))
            loadCandidates(it.id, true)
          }

          // D4b: proposal list. quiet=true (opening the editor) never shows an
          // error: the badge simply stays absent when the Host cannot list.
          function loadProposals(identityId, quiet) {
            if (!sessionId || !identityId) return
            if (!quiet) setProp(function (p) { return p.id === identityId ? Object.assign({}, p, { listStatus: 'loading', listError: null }) : p })
            rpcCall(rpc, 'listDefinitionProposals', { sessionId: sessionId, identityId: identityId }).then(function (res) {
              if (!mountedRef.current) return
              setProp(function (p) {
                if (p.id !== identityId) return p
                if (res && res.ok && res.value) {
                  var list = Array.isArray(res.value.proposals) ? res.value.proposals : []
                  return Object.assign({}, p, { listStatus: 'ready', list: list, openCount: typeof res.value.openCount === 'number' ? res.value.openCount : list.length, listError: null })
                }
                if (res && res.aborted) return p
                return quiet ? Object.assign({}, p, { listStatus: 'idle' }) : Object.assign({}, p, { listStatus: 'error', listError: (res && res.error) || null })
              })
            })
          }

          function openProposals() {
            if (ui.busy || sending || !edit.id) return
            setProp(function (p) { return Object.assign({}, p, { detail: null, detailStatus: 'idle', detailError: null, note: '', confirming: null, decideError: null, notice: '' }) })
            setUi(function (u) { return Object.assign({}, u, { view: 'proposals', formErr: null, saveError: null, busy: null }) })
            loadProposals(edit.id, false)
          }

          function backToEditFromProposals() {
            setUi(function (u) { return Object.assign({}, u, { view: 'consolidate', formErr: null, saveError: null, busy: null }) })
          }

          function openProposalDetail(proposalId) {
            if (!sessionId || !edit.id || prop.busy) return
            var id = edit.id
            setProp(function (p) { return Object.assign({}, p, { detail: null, detailStatus: 'loading', detailError: null, note: '', confirming: null, decideError: null, notice: '' }) })
            setUi(function (u) { return Object.assign({}, u, { view: 'proposalDetail', formErr: null, saveError: null, busy: null }) })
            rpcCall(rpc, 'getDefinitionProposal', { sessionId: sessionId, identityId: id, proposalId: proposalId }).then(function (res) {
              if (!mountedRef.current) return
              setProp(function (p) {
                if (p.id !== id) return p
                if (res && res.ok && res.value) return Object.assign({}, p, { detail: res.value, detailStatus: 'ready', detailError: null })
                if (res && res.aborted) return p
                return Object.assign({}, p, { detail: null, detailStatus: 'error', detailError: (res && res.error) || null })
              })
            })
          }

          function backToProposalList() {
            if (prop.busy) return
            setProp(function (p) { return Object.assign({}, p, { detail: null, detailStatus: 'idle', detailError: null, note: '', confirming: null, decideError: null }) })
            setUi(function (u) { return Object.assign({}, u, { view: 'proposals', formErr: null, saveError: null, busy: null }) })
            if (edit.id) loadProposals(edit.id, false)
          }

          // First click only arms a confirmation; nothing is written until the
          // explicit second click (decideProposal).
          function armProposalDecision(action) {
            if (prop.busy || !prop.detail) return
            setProp(function (p) { return Object.assign({}, p, { confirming: action, decideError: null }) })
          }

          function disarmProposalDecision() {
            if (prop.busy) return
            setProp(function (p) { return Object.assign({}, p, { confirming: null, decideError: null }) })
          }

          function decideProposal() {
            var action = prop.confirming
            var d = prop.detail
            if (!action || !d || !d.proposal || prop.busy || sending || !sessionId || !edit.id) return
            if (action === 'accept' ? !d.canAccept : !d.canReject) return
            var id = edit.id
            var name = edit.name
            var payload = { sessionId: sessionId, identityId: id, proposalId: d.proposal.id, action: action }
            var note = String(prop.note || '').trim()
            if (note) payload.note = note
            setProp(function (p) { return Object.assign({}, p, { busy: true, decideError: null }) })
            rpcCall(rpc, 'decideDefinitionProposal', payload).then(function (res) {
              if (!mountedRef.current) return
              if (res && res.ok) {
                var v = res.value || {}
                var notice
                if (action === 'accept') {
                  var newText = typeof v.currentDefinition === 'string' ? v.currentDefinition : d.proposal.text
                  var newVersion = typeof v.currentVersion === 'number' ? v.currentVersion : edit.version + 1
                  var acceptedEvidence = Array.isArray(d.proposal.evidence) ? d.proposal.evidence : []
                  var acceptedUnverified = acceptedEvidence.filter(function (ev) { return !(ev && ev.verified === true) }).length
                  setSnap(function (prev) {
                    var data0 = prev && prev.data
                    if (!data0 || !data0.identities || !data0.identities.items) return prev
                    var nextItems = data0.identities.items.map(function (it) {
                      return it && it.id === id ? Object.assign({}, it, { definition: newText, definitionVersion: newVersion, definitionError: null }) : it
                    })
                    return Object.assign({}, prev, { data: Object.assign({}, data0, { identities: Object.assign({}, data0.identities, { items: nextItems }) }) })
                  })
                  setEdit(function (e0) { return e0.id === id ? Object.assign({}, e0, { definition: newText, version: newVersion, error: null }) : e0 })
                  notice = '已接受提议并应用到「' + name + '」（v' + newVersion + '）'
                  if (acceptedUnverified > 0) notice += '。注意：未核实证据 ' + acceptedUnverified + ' 条'
                  if (typeof v.warning === 'string' && v.warning) notice += '。' + v.warning
                } else {
                  notice = '已拒绝该提议，身份定义未改动'
                }
                setProp(function (p) { return p.id === id ? Object.assign({}, p, { busy: false, detail: null, detailStatus: 'idle', note: '', confirming: null, decideError: null, notice: notice }) : p })
                setUi(function (u) { return Object.assign({}, u, { view: 'proposals', busy: null, formErr: null, saveError: null }) })
                loadProposals(id, false)
              } else if (res && !res.aborted) {
                setProp(function (p) { return p.id === id ? Object.assign({}, p, { busy: false, decideError: res.error || null }) : p })
                // The definition moved or the proposal was decided elsewhere: re-read it so the buttons reflect Host truth.
                var code = res.error && res.error.code
                if (code === 'DEFINITION_VERSION_CONFLICT' || code === 'DEFINITION_PROPOSAL_INVALID') {
                  rpcCall(rpc, 'getDefinitionProposal', { sessionId: sessionId, identityId: id, proposalId: d.proposal.id }).then(function (r2) {
                    if (!mountedRef.current || !r2 || !r2.ok || !r2.value) return
                    setProp(function (p) { return p.id === id ? Object.assign({}, p, { detail: r2.value, confirming: null }) : p })
                  })
                  doFetch(false)
                }
              } else {
                setProp(function (p) { return Object.assign({}, p, { busy: false }) })
              }
            })
          }

          function backToMainFromEdit() {
            setUi(function (u) { return Object.assign({}, u, { view: 'manageIdentities', formErr: null, saveError: null, busy: null }) })
          }

          // ----------------------------------------------------------------
          // v0.7.0: 记忆 / 灵魂候选 (read-only list; decide is the only write
          // path and requires an explicit second click).
          // ----------------------------------------------------------------
          // quiet=true (opening the editor) never shows an error: the badge
          // simply stays absent when the Host cannot list.
          function loadCandidates(identityId, quiet) {
            if (!sessionId || !identityId) return
            if (!quiet) setCand(function (c) { return c.id === identityId ? Object.assign({}, c, { status: 'loading', error: null }) : c })
            rpcCall(rpc, 'listCandidates', { sessionId: sessionId }).then(function (res) {
              if (!mountedRef.current) return
              setCand(function (c) {
                if (c.id !== identityId) return c
                if (res && res.ok && res.value) {
                  if (res.value.identityId !== identityId) {
                    return Object.assign({}, c, { status: 'error', openCount: null, list: [], error: { code: 'SESSION_IDENTITY_LOCKED', message: '当前会话未绑定该身份，无法审阅候选。', details: { field: 'identityId' } } })
                  }
                  var list = Array.isArray(res.value.candidates) ? res.value.candidates : []
                  return Object.assign({}, c, {
                    status: 'ready',
                    list: list,
                    openCount: typeof res.value.openCount === 'number' ? res.value.openCount : list.length,
                    memoryProviderAvailable: res.value.memoryProviderAvailable !== false,
                    error: null,
                  })
                }
                if (res && res.aborted) return c
                return quiet ? Object.assign({}, c, { status: 'idle' }) : Object.assign({}, c, { status: 'error', error: (res && res.error) || null })
              })
            })
          }

          function openCandidates() {
            if (ui.busy || sending || !edit.id) return
            setCand(function (c) { return Object.assign({}, c, { confirming: null, decideError: null, notice: '' }) })
            setUi(function (u) { return Object.assign({}, u, { view: 'candidates', formErr: null, saveError: null, busy: null }) })
            loadCandidates(edit.id, false)
          }

          function backToEditFromCandidates() {
            if (cand.busy) return
            setUi(function (u) { return Object.assign({}, u, { view: 'consolidate', formErr: null, saveError: null, busy: null }) })
          }

          function armCandidateDecision(candidateId, action) {
            if (cand.busy || cand.confirming) return
            setCand(function (c) { return Object.assign({}, c, { confirming: { candidateId: candidateId, action: action }, decideError: null }) })
          }

          function disarmCandidateDecision() {
            if (cand.busy) return
            setCand(function (c) { return Object.assign({}, c, { confirming: null, decideError: null }) })
          }

          function confirmCandidateDecision() {
            var c0 = cand.confirming
            if (!c0 || cand.busy || sending || !sessionId || !edit.id) return
            var cid = edit.id
            var name = edit.name
            var payload = { sessionId: sessionId, identityId: cid, candidateId: c0.candidateId, action: c0.action }
            setCand(function (c) { return Object.assign({}, c, { busy: true, decideError: null }) })
            rpcCall(rpc, 'decideCandidate', payload).then(function (res) {
              if (!mountedRef.current) return
              if (res && res.ok) {
                var v = res.value || {}
                var notice
                if (c0.action === 'accept') {
                  notice = '已接受候选并写入「' + name + '」'
                  var applied = v.candidate ? v.candidate.applied : null
                  if (applied && typeof applied.soul_version === 'number') notice += '，灵魂版本更新为 v' + applied.soul_version
                  if (typeof v.warning === 'string' && v.warning) notice += '。' + v.warning
                } else {
                  notice = '已拒绝该候选，未写入任何内容'
                }
                setCand(function (c) { return c.id === cid ? Object.assign({}, c, { busy: false, confirming: null, decideError: null, notice: notice }) : c })
                loadCandidates(cid, false)
              } else if (res && !res.aborted) {
                setCand(function (c) { return c.id === cid ? Object.assign({}, c, { busy: false, confirming: null, decideError: res.error || null }) : c })
                // The candidate was decided elsewhere or is gone: re-read the list
                // so the rows reflect Host truth.
                loadCandidates(cid, false)
              } else {
                setCand(function (c) { return Object.assign({}, c, { busy: false }) })
              }
            })
          }

          // v0.4.4: from the edit view, ask the Host what would block deletion,
          // then show a confirmation view. Nothing is written until the final
          // confirm click; delete never carries force from the UI.
          function openDeleteForEdit() {
            if (ui.busy || sending || !sessionId || !edit.id) return
            var id = edit.id
            var name = edit.name
            setDeleteUi({ id: id, name: name, preview: null, loading: true, error: null, checked: false, busy: false })
            setUi(function (u) { return Object.assign({}, u, { view: 'deleteIdentity', saveError: null, formErr: null, busy: null }) })
            rpcCall(rpc, 'identityDeletePreview', { sessionId: sessionId, identityId: id }).then(function (res) {
              if (!mountedRef.current) return
              if (res && res.ok) {
                setDeleteUi(function (d) { return d.id === id ? Object.assign({}, d, { preview: res.value, loading: false, error: null }) : d })
              } else if (res && !res.aborted) {
                setDeleteUi(function (d) { return d.id === id ? Object.assign({}, d, { preview: null, loading: false, error: res.error || new Error('无法读取删除预览') }) : d })
              }
            })
          }

          function cancelDeleteIdentity() {
            if (deleteUi.busy) return
            setDeleteUi({ id: null, name: '', preview: null, loading: false, error: null, checked: false, busy: false })
            setUi(function (u) { return Object.assign({}, u, { view: 'edit', saveError: null, formErr: null, busy: null }) })
          }

          function confirmDeleteIdentity() {
            var d = deleteUi
            if (!d.id || d.busy || sending) return
            if (!d.preview || !d.preview.canDelete || !d.checked) return
            var id = d.id
            setDeleteUi(function (prev) { return Object.assign({}, prev, { busy: true, error: null }) })
            rpcCall(rpc, 'deleteIdentity', { sessionId: sessionId, identityId: id, confirm: id }).then(function (res) {
              if (!mountedRef.current) return
              if (res && res.ok) {
                var v = res.value || {}
                var deletedName = (d.preview && d.preview.name) || d.name || id
                if (v.state) {
                  rememberCatalog(v.state)
                  // Drop stale snapshots that still list the deleted identity,
                  // then store the authoritative state the Host returned.
                  forgetState(sessionId, id)
                  rememberState(sessionId, v.state)
                  setSnap({ status: 'ready', data: v.state, error: null })
                } else {
                  forgetState(sessionId, id)
                  doFetch(false)
                }
                setDeleteUi({ id: null, name: '', preview: null, loading: false, error: null, checked: false, busy: false })
                setEdit({ id: null, name: '', definition: '', version: 0, error: null })
                setUi(function (u) {
                  return Object.assign({}, u, {
                    open: false, view: 'main', busy: null, saveError: null, formErr: null, creating: false,
                    savedNotice: '',
                    notice: '已删除身份 ' + deletedName + '（备份 ' + ((v.deleted && v.deleted.backupId) || '') + '）',
                  })
                })
              } else if (res && !res.aborted) {
                setDeleteUi(function (prev) { return Object.assign({}, prev, { busy: false, error: res.error || new Error('删除失败') }) })
                setUi(function (u) { return Object.assign({}, u, { busy: null }) })
              }
            })
          }

          function submitDefinition(e) {
            if (e && typeof e.preventDefault === 'function') e.preventDefault()
            if (ui.busy || sending || !sessionId || !edit.id) return
            if (edit.error) return
            seqRef.current++
            var mySeq = seqRef.current
            if (abortRef.current) {
              try { abortRef.current.abort() } catch (ignored) { /* noop */ }
            }
            var ac = typeof AbortController === 'function' ? new AbortController() : null
            abortRef.current = ac
            setUi(function (u) { return Object.assign({}, u, { busy: 'definition', formErr: null, saveError: null, notice: '' }) })
            var payload = {
              sessionId: sessionId,
              identityId: edit.id,
              definition: String(edit.definition === undefined || edit.definition === null ? '' : edit.definition),
              expectVersion: edit.version,
              reason: 'client 编辑身份定义',
            }
            rpcCall(rpc, 'setDefinition', payload, ac ? ac.signal : undefined).then(function (res) {
              if (!mountedRef.current || mySeq !== seqRef.current) return
              if (res.ok) {
                var value = res.value || {}
                var newText = typeof value.definition === 'string' ? value.definition : payload.definition
                var newVersion = typeof value.version === 'number' ? value.version : edit.version + 1
                // Update the cached state so re-opening the editor prefills the new text/version.
                setSnap(function (prev) {
                  var d = prev && prev.data
                  if (!d || !d.identities || !d.identities.items) return prev
                  var nextItems = d.identities.items.map(function (it) {
                    return it && it.id === edit.id ? Object.assign({}, it, { definition: newText, definitionVersion: newVersion, definitionError: null }) : it
                  })
                  return Object.assign({}, prev, { data: Object.assign({}, d, { identities: Object.assign({}, d.identities, { items: nextItems }) }) })
                })
                var savedText = '已保存「' + edit.name + '」的身份定义（v' + newVersion + '）'
                if (typeof value.warning === 'string' && value.warning) savedText += '。' + value.warning
                setUi(function (u) { return Object.assign({}, u, { busy: null, saveError: null, formErr: null, view: 'manageIdentities', savedNotice: savedText, notice: '身份定义已保存' }) })
              } else if (!res.aborted) {
                setUi(function (u) { return Object.assign({}, u, { busy: null, saveError: res.error }) })
                // Someone else advanced the version: refresh the cached state in
                // the background so the next open of this form starts from the
                // new version, while this form keeps the user's unsaved text.
                if (res.error && res.error.code === 'DEFINITION_VERSION_CONFLICT') doFetch(false)
              } else {
                setUi(function (u) { return Object.assign({}, u, { busy: null }) })
              }
            })
          }

          function submitCreate(e) {
            if (e && typeof e.preventDefault === 'function') e.preventDefault()
            if (ui.busy || sending || !sessionId) return
            var name = String(form.name || '').trim()
            var slug = String(form.slug || '').trim()
            var bio = String(form.bio || '').trim()
            var definition = String(form.definition === undefined || form.definition === null ? '' : form.definition)
            if (!name) {
              setUi(function (u) { return Object.assign({}, u, { formErr: '请填写名字（显示名称）。' }) })
              return
            }
            if (slug && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(slug)) {
              setUi(function (u) { return Object.assign({}, u, { formErr: 'Slug 只能包含小写字母、数字和连字符，且以字母或数字开头（最多 48 位）。' }) })
              return
            }
            seqRef.current++
            var mySeq = seqRef.current
            if (abortRef.current) {
              try { abortRef.current.abort() } catch (ignored) { /* noop */ }
            }
            var ac = typeof AbortController === 'function' ? new AbortController() : null
            abortRef.current = ac
            setUi(function (u) { return Object.assign({}, u, { busy: 'create', formErr: null, saveError: null }) })
            var payload = { sessionId: sessionId, name: name }
            if (slug) payload.slug = slug
            if (bio) payload.bio = bio
            if (definition.trim() !== '') payload.definition = definition
            rpcCall(rpc, 'createIdentity', payload, ac ? ac.signal : undefined).then(function (res) {
              if (!mountedRef.current || mySeq !== seqRef.current) return
              if (res.ok) {
                var value = res.value
                var newName = value && value.createdIdentityId ? value.createdIdentityId : name
                var list = value && value.identities && value.identities.items ? value.identities.items : []
                for (var i = 0; i < list.length; i++) {
                  if (list[i] && list[i].id === value.createdIdentityId && list[i].name) newName = list[i].name
                }
                setForm({ slug: '', name: '', bio: '', definition: '' })
                applyNewState(value, '已创建并选中身份：' + newName)
              } else if (!res.aborted) {
                setUi(function (u) { return Object.assign({}, u, { busy: null, formErr: res.error }) })
              } else {
                setUi(function (u) { return Object.assign({}, u, { busy: null }) })
              }
            })
          }

          // v0.4.2: anchor list body (search, group, archive filter, row menu).
          function setAnchorUi(patch) {
            if (typeof patch === 'function') {
              setAnchorState(patch)
            } else {
              setAnchorState(function (s) { return Object.assign({}, s, patch) })
            }
          }

          function copyAnchorId(anchorId) {
            var done = function (text) { setAnchorUi({ menuFor: null, toast: { text: text, undo: null }, error: null }) }
            try {
              if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                navigator.clipboard.writeText(anchorId).then(function () { done('已复制会话 ID') }, function () { done('复制失败，请手动选择') })
                return
              }
            } catch (ignoredCopy) { /* fall through */ }
            done('当前环境不支持复制')
          }

          function archiveAnchorRow(anchorId, archive) {
            if (anchorState.busyId || ui.busy || sending || !sessionId) return
            setAnchorUi({ busyId: anchorId, menuFor: null, error: null, toast: null })
            var payload = { sessionId: sessionId, anchorId: anchorId }
            var req
            if (archive) req = rpcCall(rpc, 'archiveAnchor', payload)
            else req = rpcCall(rpc, 'unarchiveAnchor', payload)
            req.then(function (res) {
              if (!mountedRef.current) return
              if (res.ok) {
                // Archive responses can briefly lose title enrichment for the
                // just-archived row. Keep the titles already on screen until a
                // fresh state read supplies them again.
                var merged = res.value
                try {
                  var prevAnchors = (snap && snap.data && snap.data.anchors) || []
                  var prevById = {}
                  for (var pi = 0; pi < prevAnchors.length; pi++) prevById[prevAnchors[pi].anchorId] = prevAnchors[pi]
                  var nextAnchors = (merged && merged.anchors) || []
                  for (var ni = 0; ni < nextAnchors.length; ni++) {
                    var na = nextAnchors[ni]
                    var old = prevById[na.anchorId]
                    if (na && !na.title && old && old.title) na.title = old.title
                    if (na && na.successors && na.successors.length) {
                      var oldSucc = (old && old.successors) || []
                      for (var si = 0; si < na.successors.length; si++) {
                        var nsucc = na.successors[si]
                        if (nsucc.title) continue
                        for (var oi = 0; oi < oldSucc.length; oi++) {
                          if (oldSucc[oi].sessionId === nsucc.sessionId && oldSucc[oi].title) { nsucc.title = oldSucc[oi].title; break }
                        }
                      }
                    }
                  }
                } catch (ignoredMerge) { /* keep the fresh value on any shape surprise */ }
                rememberState(sessionId, merged)
                setSnap({ status: 'ready', data: merged, error: null })
                setAnchorUi({ busyId: null, toast: { text: archive ? '已归档旧对话' : '已撤销归档', undo: { anchorId: anchorId, archive: !archive } } })
              } else if (!res.aborted) {
                setAnchorUi({ busyId: null, error: res.error })
              } else {
                setAnchorUi({ busyId: null })
              }
            })
          }

          // v0.4.3: clicking a row no longer selects immediately — it opens the
          // detail view. Selecting requires the explicit checkbox + save.
          function openAnchorDetail(anchorId) {
            if (ui.busy || sending || !sessionId) return
            retryRef.current = null
            setUi(function (u) { return Object.assign({}, u, { view: 'anchorDetail', saveError: null, formErr: null, savedNotice: '' }) })
            setAnchorUi({ detail: { anchorId: anchorId, status: 'loading', data: null, error: null }, detailChecked: false, error: null })
            rpcCall(rpc, 'anchorDetail', { sessionId: sessionId, anchorId: anchorId }).then(function (res) {
              if (!mountedRef.current) return
              if (res.ok) {
                setAnchorUi(function (s) {
                  return s.detail && s.detail.anchorId === anchorId
                    ? Object.assign({}, s, { detail: { anchorId: anchorId, status: 'ready', data: res.value, error: null } })
                    : s
                })
              } else if (!res.aborted) {
                setAnchorUi(function (s) {
                  return s.detail && s.detail.anchorId === anchorId
                    ? Object.assign({}, s, { detail: { anchorId: anchorId, status: 'error', data: null, error: res.error } })
                    : s
                })
              }
            })
          }

          function closeAnchorDetail() {
            setAnchorUi({ detail: null, detailChecked: false, error: null })
            setUi(function (u) { return Object.assign({}, u, { view: 'anchor', saveError: null }) })
          }

          function confirmAnchorDetail() {
            var d = anchorState.detail
            if (!d || d.status !== 'ready' || !d.data) return
            if (!anchorState.detailChecked) {
              setAnchorUi({ error: { code: 'INVALID_ARGS', message: '请先勾选“接续这条对话”再保存。' } })
              return
            }
            selectChoice({ mode: 'identity', identityId: d.data.identityId, anchorId: d.data.anchorId }, '已接续旧对话的身份：' + (d.data.identityName || d.data.identityId))
          }

          function renderAnchorBody(data, busy) {
            var anchors = data.anchors || []
            var host = data.anchorHost || { archiveSupported: false, archiveKnown: false, warnings: [] }
            var model = buildAnchorModel(anchors, { query: anchorState.query, includeArchived: anchorState.includeArchived })
            var curA = currentChecked(data)
            var items = []
            items.push(h('div', { key: 'anchor-tools', className: 'ai-idp-anchor-tools' },
              h('input', {
                className: 'ai-idp-input',
                name: 'anchor-search',
                type: 'search',
                autoComplete: 'off',
                spellCheck: 'false',
                placeholder: '搜索标题 / 内容，或输入会话 ID 前缀（≥4 位）',
                'aria-label': '搜索旧对话',
                value: anchorState.query,
                onChange: function (e) { setAnchorUi({ query: e && e.target ? String(e.target.value) : '' }) },
              }),
              h('label', { className: 'ai-idp-anchor-check' },
                h('input', {
                  type: 'checkbox',
                  name: 'anchor-include-archived',
                  checked: !!anchorState.includeArchived,
                  onChange: function (e) { setAnchorUi({ includeArchived: !!(e && e.target && e.target.checked) }) },
                }),
                h('span', {}, '含已归档 / 不可用')
              )
            ))
            if (anchorState.error) {
              items.push(h(AlertBlock, { key: 'anchor-error', error: anchorState.error, allowRetry: false, busy: false }))
            }
            if (anchorState.toast) {
              items.push(h('div', { key: 'anchor-toast', className: 'ai-idp-saved ai-idp-anchor-toast', role: 'status', 'aria-live': 'polite' },
                h('span', {}, anchorState.toast.text),
                anchorState.toast.undo
                  ? h('button', { type: 'button', className: 'ai-idp-retry', onClick: function () { archiveAnchorRow(anchorState.toast.undo.anchorId, anchorState.toast.undo.archive) } }, '撤销')
                  : null,
                h('button', { type: 'button', className: 'ai-idp-retry', 'aria-label': '关闭提示', onClick: function () { setAnchorUi({ toast: null }) } }, '×')
              ))
            }
            if (host.warnings && host.warnings.length && !host.archiveKnown) {
              items.push(h('div', { key: 'anchor-degraded', className: 'ai-idp-anchor-reason', role: 'note' }, '宿主会话信息不完整：部分标题 / 归档状态不可用，不会按已归档处理。'))
            }
            if (!model.count) {
              var emptyText = model.searching
                ? '没有匹配的旧对话'
                : anchors.length
                  ? '没有可接续的旧对话（已隐藏 ' + model.hidden + ' 条已归档或不可用）。勾选“含已归档 / 不可用”可查看。'
                  : '暂无已绑定旧会话'
              items.push(h('div', { key: 'anchor-empty', className: 'ai-idp-empty', role: 'status' }, emptyText))
            }
            for (var gi = 0; gi < model.groups.length; gi++) {
              var group = model.groups[gi]
              var rowEls = group.rows.map(function (a) {
                var stale = anchorUnavailable(a)
                var name = a.identityName || a.identityId || '未知身份'
                var title = a.title || a.label || a.shortId || a.anchorId
                var reasonText = '锚点不可用'
                if (a.reason && a.reason.code === 'ANCHOR_IDENTITY_MISSING') reasonText = '原身份已删除'
                else if (a.reason && a.reason.code === 'ANCHOR_IDENTITY_CONFLICT') reasonText = '接续身份冲突'
                else if (!a.identityKnown) reasonText = '原身份已删除'
                var checked = !stale && curA.kind === 'anchor' && curA.anchorId === a.anchorId
                var menuOpen = anchorState.menuFor === a.anchorId
                var rowBusy = anchorState.busyId === a.anchorId
                var succText = anchorSuccessorText(a)
                return h(
                  'div',
                  { key: 'anchor-' + a.anchorId, className: 'ai-idp-anchor-row' + (a.archived === true ? ' is-archived' : '') },
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'menuitemradio',
                      'aria-checked': checked ? 'true' : 'false',
                      'aria-disabled': stale || busy || sending || rowBusy ? 'true' : undefined,
                      disabled: stale || busy || sending || rowBusy,
                      className: 'ai-idp-item ai-idp-anchor',
                      onClick: stale
                        ? undefined
                        : function () {
                            openAnchorDetail(a.anchorId)
                          },
                    },
                    h('span', { className: 'ai-idp-avatar', 'aria-hidden': 'true' }, firstChar(name)),
                    h(
                      'span',
                      { className: 'ai-idp-body' },
                      h(
                        'span',
                        { className: 'ai-idp-line' },
                        h('span', { className: 'ai-idp-item-title ai-idp-anchor-title' }, title),
                        a.lastActive || a.time ? h('time', { className: 'ai-idp-anchor-time', dateTime: a.lastActive || a.time }, formatTime(a.lastActive || a.time)) : null
                      ),
                      a.gist ? h('span', { className: 'ai-idp-anchor-gist' }, String(a.gist)) : null,
                      h(
                        'span',
                        { className: 'ai-idp-anchor-meta' },
                        h('span', { className: 'ai-idp-mini' }, name),
                        a.archived === true ? h('span', { className: 'ai-idp-tag' }, '已归档') : null,
                        h('span', {}, stale ? reasonText : '身份锚点可用')
                      ),
                      a.archived === true || stale ? h('span', { className: 'ai-idp-anchor-reason' }, '原身份：' + name + (succText ? ' · ' + succText : '')) : succText ? h('span', { className: 'ai-idp-anchor-reason' }, succText) : null,
                      stale && a.reason && a.reason.message
                        ? h('span', { className: 'ai-idp-anchor-reason' }, String(a.reason.message))
                        : stale
                          ? h('span', { className: 'ai-idp-anchor-reason' }, '这条旧对话的锚点已不可用，无法接续。')
                          : null,
                      !stale && a.anchorId ? h('span', { className: 'ai-idp-anchor-reason' }, '锚点 ' + String(a.shortId || a.anchorId)) : null
                    ),
                    h(
                      'span',
                      { className: 'ai-idp-trail' },
                      stale ? h('span', { className: 'ai-idp-tag is-warn' }, reasonText) : checked ? h(Icon, { name: 'check', size: 15, className: 'ai-idp-check' }) : h(Icon, { name: 'right', size: 13 })
                    )
                  ),
                  h('button', {
                    type: 'button',
                    role: 'menuitem',
                    className: 'ai-idp-anchor-more',
                    'aria-label': '更多操作：' + title,
                    'aria-haspopup': 'true',
                    'aria-expanded': menuOpen ? 'true' : 'false',
                    disabled: !!anchorState.busyId || busy || sending,
                    onClick: function () { setAnchorUi({ menuFor: menuOpen ? null : a.anchorId }) },
                  }, '…'),
                  menuOpen
                    ? h('div', { className: 'ai-idp-anchor-menu', role: 'group', 'aria-label': '旧对话操作' },
                        h('button', { type: 'button', role: 'menuitem', className: 'ai-idp-retry', onClick: function () { copyAnchorId(a.anchorId) } }, '复制会话 ID'),
                        host.archiveSupported
                          ? a.archived === true
                            ? h('button', { type: 'button', role: 'menuitem', className: 'ai-idp-retry', onClick: function () { archiveAnchorRow(a.anchorId, false) } }, '撤销归档')
                            : h('button', { type: 'button', role: 'menuitem', className: 'ai-idp-retry', onClick: function () { archiveAnchorRow(a.anchorId, true) } }, '归档')
                          : h('span', { className: 'ai-idp-anchor-reason' }, '当前宿主不支持归档')
                      )
                    : null
                )
              })
              items.push(h('div', { key: 'anchor-group-' + group.key, className: 'ai-idp-anchor-group', role: 'group', 'aria-label': group.title },
                h('div', { className: 'ai-idp-anchor-group-title' }, group.title),
                rowEls))
            }
            return h('div', { className: 'ai-idp-menu', role: 'menu', 'aria-label': '可接续的旧对话' }, items)
          }

          function onPopKeyDown(e) {
            if (!e) return
            var key = e.key
            if (key === 'Escape') {
              if (e.preventDefault) e.preventDefault()
              if (e.stopPropagation) e.stopPropagation()
              // P4-D3b: sub-views pop one level back to the main menu first;
              // only Escape from the main menu closes the popover (as before).
              goBack()
              return
            }
            if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return
            var pop = popRef.current
            if (!pop || typeof pop.querySelectorAll !== 'function') return
            var nodes = pop.querySelectorAll('button[role="menuitemradio"]:not([disabled]):not([aria-disabled="true"]),button[role="menuitem"]:not([disabled])')
            if (!nodes || !nodes.length) return
            if (e.preventDefault) e.preventDefault()
            var list = Array.prototype.slice.call(nodes)
            var idx = list.indexOf(document.activeElement)
            var next = idx
            if (key === 'ArrowDown') next = idx < 0 ? 0 : (idx + 1) % list.length
            else if (key === 'ArrowUp') next = idx < 0 ? list.length - 1 : (idx - 1 + list.length) % list.length
            else if (key === 'Home') next = 0
            else if (key === 'End') next = list.length - 1
            if (list[next] && typeof list[next].focus === 'function') list[next].focus()
          }

          if (!sessionId) return null

          var status = snap.status
          var data = snap.data
          var chip = data ? deriveChip(data) : null
          var locked = (data && data.selection && data.selection.locked) || (data && data.selectable === false) || status === 'locked'
          var reading = status === 'loading' && !data
          var failed = status === 'error'
          var busy = ui.busy !== null

          // ----------------------------------------------------------------
          // Chip (+ note + retry + live region)
          // ----------------------------------------------------------------
          var chipChildren = []
          if (reading) {
            chipChildren.push(h(Icon, { name: 'user', size: 14 }))
            chipChildren.push(h('span', { className: 'ai-idp-chip-soft' }, '身份'))
            chipChildren.push(h('span', { className: 'ai-idp-chip-val' }, '…'))
          } else if (failed || !chip) {
            chipChildren.push(h(Icon, { name: 'warn', size: 14 }))
            chipChildren.push(h('span', { className: 'ai-idp-chip-soft' }, '身份'))
            chipChildren.push(h('span', { className: 'ai-idp-chip-val' }, '暂不可用'))
          } else if (locked) {
            chipChildren.push(h(Icon, { name: 'lock', size: 14 }))
            chipChildren.push(h('span', { className: 'ai-idp-chip-soft' }, '身份'))
            chipChildren.push(h('span', { className: 'ai-idp-chip-val' }, chip.value))
          } else if (chip.tone === 'error') {
            chipChildren.push(h(Icon, { name: 'warn', size: 14 }))
            chipChildren.push(h('span', { className: 'ai-idp-chip-soft' }, '身份'))
            chipChildren.push(h('span', { className: 'ai-idp-chip-val' }, chip.value))
          } else {
            chipChildren.push(h(Icon, { name: 'user', size: 14 }))
            chipChildren.push(h('span', { className: 'ai-idp-chip-soft' }, '身份'))
            chipChildren.push(h('span', { className: 'ai-idp-chip-val' }, chip.value))
            if (!sending) chipChildren.push(h(Icon, { name: 'chevron', size: 12, className: 'ai-idp-chev' }))
          }

          var chipClass = 'ai-idp-chip'
          if (chip && !failed && !reading) {
            if (locked) chipClass += ' is-locked'
            else if (chip.tone === 'error') chipClass += ' is-error'
            else if (chip.tone === 'override') chipClass += ' is-override'
            else if (chip.tone === 'muted') chipClass += ' is-muted'
          }
          var tooltip = ''
          if (reading) tooltip = '正在读取对话身份'
          else if (failed) tooltip = errorTitle(snap.error) + '：' + errorDetail(snap.error)
          else if (chip) {
            if (locked) tooltip = chip.value + ' · 已锁定'
            else if (chip.tone === 'error') tooltip = errorTitle(chip.error) + '：' + errorDetail(chip.error)
            else if (chip.note) tooltip = chip.note + ' · 首条消息发送后锁定'
            else tooltip = '跟随工作区默认 · 首条消息发送后锁定'
          }

          var chipEl = null
          if (!locked) {
            chipEl = h(
              'button',
              {
                type: 'button',
                ref: chipRef,
                className: chipClass,
                'aria-haspopup': 'dialog',
                'aria-expanded': ui.open ? 'true' : 'false',
                'aria-controls': ui.open ? POPOVER_ID : undefined,
                'aria-label': '对话身份：' + (chip ? chip.value : reading ? '正在读取' : '暂不可用'),
                title: tooltip,
                disabled: reading || sending,
                onClick: function () {
                  if (ui.open) closePopover(true)
                  else openPopover()
                },
                onKeyDown: function (e) {
                  if (e && e.key === 'Escape' && ui.open) {
                    if (e.preventDefault) e.preventDefault()
                    closePopover(true)
                  }
                },
              },
              chipChildren
            )
          } else {
            chipEl = h(
              'span',
              {
                ref: chipRef,
                className: chipClass,
                title: tooltip,
                'aria-label': '对话身份：' + (chip ? chip.value : '') + '，已锁定',
              },
              chipChildren
            )
          }

          var noteEl = null
          if (!failed && !reading && chip && chip.note && !locked) {
            noteEl = h('span', { className: 'ai-idp-note' + (chip.tone === 'error' ? ' is-error' : '') }, chip.note)
          } else if (failed && !ui.open) {
            noteEl = h('span', { className: 'ai-idp-note is-error', role: 'status' }, '请重新读取')
          }

          var retryEl = null
          if ((failed || (chip && chip.tone === 'error' && chip.error && (chip.error.code === 'STATE_IO_ERROR' || chip.error.retryable))) && !ui.open) {
            retryEl = h(
              'button',
              {
                type: 'button',
                className: 'ai-idp-retry',
                disabled: busy,
                onClick: function () { doFetch(true) },
              },
              '重新读取'
            )
          }

          var liveEl = h(
            'span',
            { className: 'ai-idp-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' },
            ui.notice || ''
          )

          // P4-D3.2: independent persona chip next to the identity chip.
          // v1.2.2: only shown when the effective identity has a non-default pack.
          var personaChipEl = null
          var pcChoice = effectivePackChoice(data)
          var pcHasNonDefault = !!(data && pcChoice && packsOfIdentity(data, pcChoice.identityId).some(function (p) { return !(p.slug === 'default' || p.isDefault) }))
          if (!reading && !failed && data && !locked && pcHasNonDefault) {
            var pcNone = noneSelected(data)
            var pcSlug = (data.selection && typeof data.selection.personaPack === 'string' && data.selection.personaPack) || 'default'
            var pcLabel = pcChoice ? packDisplayFor(data, pcChoice.identityId, pcSlug) : '不可用'
            var pcDisabled = sending || !pcChoice
            var pcReason = pcNone ? '本次对话不启用身份，没有人格可选' : (!pcChoice ? '当前身份不可用，无法选择人格' : '选择人格（说话方式），首条消息发送后锁定')
            personaChipEl = h('button', {
              type: 'button', className: 'ai-idp-chip ai-idp-persona-chip' + (pcDisabled ? ' is-muted' : ''),
              'aria-haspopup': 'dialog', 'aria-expanded': ui.open && ui.view !== 'main' ? 'true' : 'false',
              'aria-label': '对话人格：' + pcLabel, title: pcReason,
              disabled: pcDisabled, 'aria-disabled': pcDisabled ? 'true' : undefined,
              onClick: function () {
                if (pcDisabled) return
                if (ui.open && ui.view !== 'main') closePopover(true)
                else openPopover('persona')
              },
            },
              h(Icon, { name: 'persona', size: 14 }),
              h('span', { className: 'ai-idp-chip-soft' }, '人格'),
              h('span', { className: 'ai-idp-chip-val' }, pcLabel),
              pcDisabled ? null : h(Icon, { name: 'chevron', size: 12, className: 'ai-idp-chev' })
            )
          }

          // v1.2.2: 设置齿轮（仅新会话页，锁定后隐藏）。
          var settingsBtnEl = null
          if (!reading && !failed && data && !locked) {
            settingsBtnEl = h('button', {
              type: 'button',
              className: 'ai-idp-chip ai-idp-gear',
              'aria-label': '设置',
              'aria-haspopup': 'dialog',
              title: '设置',
              onClick: openSettings,
            }, h(Icon, { name: 'gear', size: 14 }))
          }

          var wrapper = h(
            'span',
            { className: 'ai-idp-root', ref: rootRef },
            chipEl,
            personaChipEl,
            settingsBtnEl,
            noteEl,
            retryEl,
            liveEl
          )

          // ----------------------------------------------------------------
          // Portal popover
          // ----------------------------------------------------------------
          var popEl = null
          if (ui.open) {
            var body = null
            var selectionError = data && data.selection && data.selection.error ? data.selection.error : null
            var alertErr = ui.saveError || (failed ? snap.error : null) || selectionError
            // Only offer the retry action for errors that can be retried by an
            // explicit user action (I/O retryable or a failed select).
            var allowAlertRetry = !!(ui.saveError && retryRef.current)
            var header = null
            var footer = null

            if (ui.view === 'main') {
              header = h(
                'header',
                { className: 'ai-idp-header' },
                h(
                  'div',
                  { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '对话身份'),
                  h('div', { className: 'ai-idp-subtitle' }, '默认跟随工作区，发送首条消息后锁定')
                ),
                h('span', { className: 'ai-idp-badge' }, data ? workspaceBadge(data) : '读取中')
              )
              if (failed || reading) {
                body = failed
                  ? h(
                      'div',
                      {},
                      h(AlertBlock, { error: snap.error, allowRetry: true, busy: busy, onRetry: function () { doFetch(true) } })
                    )
                  : h('div', { className: 'ai-idp-loading' }, '正在读取对话身份…')
              } else if (data) {
                var cur = currentChecked(data)
                var ws = data.workspace || {}
                var items = []

                // Group: 工作区
                items.push(h('div', { key: 'gl-ws', className: 'ai-idp-group', role: 'presentation' }, '工作区'))
                items.push(
                  h(
                    'button',
                    {
                      key: 'item-workspace',
                      type: 'button',
                      role: 'menuitemradio',
                      'aria-checked': cur.kind === 'workspace' ? 'true' : 'false',
                      className: 'ai-idp-item',
                      disabled: busy || sending,
                      'aria-disabled': busy || sending ? 'true' : undefined,
                      onClick: function () { selectChoice({ mode: 'workspace' }, '已改为跟随工作区') },
                    },
                    h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'workspace', size: 14 })),
                    h(
                      'span',
                      { className: 'ai-idp-body' },
                      h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '跟随工作区')),
                      h('span', { className: 'ai-idp-desc' }, defaultDescription(data))
                    ),
                    h(
                      'span',
                      { className: 'ai-idp-trail' },
                      cur.kind === 'workspace' ? h('span', { className: 'ai-idp-tag' }, '当前') : null,
                      cur.kind === 'workspace' ? h(Icon, { name: 'check', size: 15, className: 'ai-idp-check' }) : null
                    )
                  )
                )

                // Group: 已有身份
                items.push(h('div', { key: 'gl-id', className: 'ai-idp-group', role: 'presentation' }, '已有身份'))
                var list = (data.identities && data.identities.items) || []
                for (var i = 0; i < list.length; i++) {
                  ;(function (it) {
                    var active = cur.kind === 'identity' && cur.id === it.id
                    var hue = typeof it.hue === 'number' ? it.hue : 210
                    var avatarStyle = {
                      color: 'hsl(' + hue + ', 60%, 78%)',
                      background: 'hsla(' + hue + ', 55%, 60%, .14)',
                      borderColor: 'hsla(' + hue + ', 55%, 65%, .2)',
                    }
                    items.push(
                      h(
                        'div',
                        {
                          key: 'id-' + it.id,
                          className: 'ai-idp-row',
                        },
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'menuitemradio',
                            'aria-checked': active ? 'true' : 'false',
                            className: 'ai-idp-item',
                            disabled: busy || sending,
                            'aria-disabled': busy || sending ? 'true' : undefined,
                            onClick: function () { selectChoice({ mode: 'identity', identityId: it.id }, '已选择身份：' + (it.name || it.id)) },
                          },
                          h('span', { className: 'ai-idp-avatar', style: avatarStyle, 'aria-hidden': 'true' }, firstChar(it.name || it.id)),
                          h(
                            'span',
                            { className: 'ai-idp-body' },
                            h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, it.name || it.id)),
                            it.summary ? h('span', { className: 'ai-idp-desc' }, it.summary) : null
                          ),
                          h('span', { className: 'ai-idp-trail' }, active ? h(Icon, { name: 'check', size: 15, className: 'ai-idp-check' }) : null)
                        )
                      )
                    )
                  })(list[i])
                }
                if (ui.savedNotice) {
                  items.push(h('div', { key: 'saved-notice', className: 'ai-idp-saved', role: 'status', 'aria-live': 'polite' }, ui.savedNotice))
                }
                var invalidList = (data.identities && data.identities.invalid) || []
                for (var j = 0; j < invalidList.length; j++) {
                  ;(function (iv) {
                    items.push(
                      h(
                        'button',
                        {
                          key: 'id-bad-' + iv.id,
                          type: 'button',
                          role: 'menuitemradio',
                          'aria-checked': 'false',
                          'aria-disabled': 'true',
                          disabled: true,
                          className: 'ai-idp-item',
                        },
                        h('span', { className: 'ai-idp-avatar', 'aria-hidden': 'true' }, '!'),
                        h(
                          'span',
                          { className: 'ai-idp-body' },
                          h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, iv.id)),
                          h('span', { className: 'ai-idp-desc' }, '身份记录损坏，不可用')
                        ),
                        h('span', { className: 'ai-idp-trail' }, h('span', { className: 'ai-idp-tag is-warn' }, '不可用'))
                      )
                    )
                  })(invalidList[j])
                }

                items.push(
                  h(
                    'button',
                    {
                      key: 'item-new',
                      type: 'button',
                      role: 'menuitem',
                      className: 'ai-idp-item ai-idp-new',
                      disabled: busy || sending,
                      'aria-disabled': busy || sending ? 'true' : undefined,
                      onClick: function () {
                        setForm({ slug: '', name: '', bio: '', definition: '' })
                        setUi(function (u) { return Object.assign({}, u, { view: 'create', formErr: null, saveError: null, busy: null, savedNotice: '' }) })
                      },
                    },
                    h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'plus', size: 14 })),
                    h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '新建身份…'))),
                    h('span', { className: 'ai-idp-trail' }, h(Icon, { name: 'right', size: 13 }))
                  )
                )

                items.push(h('div', { key: 'sep', className: 'ai-idp-sep', role: 'presentation' }))

                items.push(
                  h(
                    'button',
                    {
                      key: 'item-none',
                      type: 'button',
                      role: 'menuitemradio',
                      'aria-checked': cur.kind === 'none' ? 'true' : 'false',
                      className: 'ai-idp-item',
                      disabled: busy || sending,
                      'aria-disabled': busy || sending ? 'true' : undefined,
                      onClick: function () { selectChoice({ mode: 'none' }, '本次对话不启用身份') },
                    },
                    h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'none', size: 14 })),
                    h(
                      'span',
                      { className: 'ai-idp-body' },
                      h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '不启用')),
                      h('span', { className: 'ai-idp-desc' }, '本次对话不注入人格，也不回落工作区')
                    ),
                    h('span', { className: 'ai-idp-trail' }, cur.kind === 'none' ? h(Icon, { name: 'check', size: 15, className: 'ai-idp-check' }) : null)
                  )
                )

                items.push(
                  h(
                    'button',
                    {
                      key: 'item-anchor',
                      type: 'button',
                      role: 'menuitem',
                      className: 'ai-idp-item',
                      disabled: busy || sending,
                      'aria-disabled': busy || sending ? 'true' : undefined,
                      onClick: function () {
                        setUi(function (u) { return Object.assign({}, u, { view: 'anchor', formErr: null, saveError: null }) })
                        doFetch(false)
                      },
                    },
                    h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'history', size: 14 })),
                    h(
                      'span',
                      { className: 'ai-idp-body' },
                      h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '接续旧对话…')),
                      h('span', { className: 'ai-idp-desc' }, '继承身份并记录锚点，不迁移聊天记录')
                    ),
                    h('span', { className: 'ai-idp-trail' }, h(Icon, { name: 'right', size: 13 }))
                  )
                )

                body = h('div', { className: 'ai-idp-menu', role: 'menu', 'aria-label': '身份选项' }, items)
              }
              footer = h(
                'footer',
                { className: 'ai-idp-footer' },
                h(Icon, { name: 'info', size: 12 }),
                h('span', {}, '优先级：本次显式选择 > 工作区映射 > 不注入。改工作区不会覆盖已做的显式选择。')
              )
            } else if (ui.view === 'persona') {
              // P4-D3b: pick a persona pack for the effective identity.
              var packChoice = effectivePackChoice(data)
              var packName = data ? ((data.selection && data.selection.identityName) || (packChoice && packChoice.identityId) || '') : ''
              if (!packName && packChoice) {
                var pItem = findIdentityItem(data, packChoice.identityId)
                packName = pItem ? (pItem.name || pItem.id) : packChoice.identityId
              }
              var packSlug = packChoice ? packChoice.slug : ((data && data.selection && data.selection.personaPack) || 'default')
              header = h(
                'header',
                { className: 'ai-idp-header' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'ai-idp-back',
                    'aria-label': '关闭人格包',
                    disabled: busy,
                    onClick: function () { closePopover(true) },
                  },
                  h(Icon, { name: 'back', size: 14 })
                ),
                h(
                  'div',
                  { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '人格包'),
                  h('div', { className: 'ai-idp-subtitle' }, packChoice ? packName + ' · 说话方式，随时可换，不改身份与记忆' : '当前不可选择人格包')
                )
              )
              if (failed || reading) {
                body = failed
                  ? h(AlertBlock, { error: snap.error, allowRetry: true, busy: busy, onRetry: function () { doFetch(true) } })
                  : h('div', { className: 'ai-idp-loading' }, '正在读取人格包…')
              } else if (data) {
                if (!packChoice) {
                  var whyNoPack = noneSelected(data) ? '本次对话不启用身份，不注入人格包' : '当前身份不可用或选择未生效，无法选择人格包'
                  body = h('div', { className: 'ai-idp-empty', role: 'status' }, whyNoPack)
                } else {
                  var packs = packsOfIdentity(data, packChoice.identityId)
                  if (!packs.length) {
                    body = h('div', { className: 'ai-idp-empty', role: 'status' }, '此身份没有可用的人格包')
                  } else {
                    var packRows = packs.map(function (p) {
                      var checked = p.slug === packSlug
                      return h(
                        'button',
                        {
                          key: 'pack-' + p.slug,
                          type: 'button',
                          role: 'menuitemradio',
                          'aria-checked': checked ? 'true' : 'false',
                          className: 'ai-idp-item ai-idp-pack',
                          'data-pack': p.slug,
                          disabled: busy || sending,
                          'aria-disabled': busy || sending ? 'true' : undefined,
                          onClick: function () { selectPack(packChoice, p) },
                        },
                        h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'persona', size: 14 })),
                        h(
                          'span',
                          { className: 'ai-idp-body' },
                          h(
                            'span',
                            { className: 'ai-idp-line' },
                            h('span', { className: 'ai-idp-item-title' }, packDisplayName(p, p.slug)),
                            (p.slug === 'default' || p.isDefault) ? h('span', { className: 'ai-idp-tag' }, '默认') : null
                          ),
                          p.description ? h('span', { className: 'ai-idp-desc ai-idp-pack-desc' }, p.description) : null
                        ),
                        h('span', { className: 'ai-idp-trail' }, checked ? h(Icon, { name: 'check', size: 15, className: 'ai-idp-check' }) : null)
                      )
                    })
                    body = h('div', { className: 'ai-idp-menu', role: 'menu', 'aria-label': '人格包选项' }, packRows)
                  }
                }
              }
              footer = h(
                'footer',
                { className: 'ai-idp-footer' },
                h(Icon, { name: 'info', size: 12 }),
                h('span', {}, '只改本次对话的人格包，不改身份；首条消息发送后锁定。')
              )
            } else if (ui.view === 'packs') {
              var mgrId = mgrIdentityId()
              var mgrItem = findIdentityItem(data, mgrId)
              var mgrName = mgrItem ? (mgrItem.name || mgrItem.id) : (mgrId || '')
              header = h('header', { className: 'ai-idp-header' },
                h('button', { type: 'button', className: 'ai-idp-back', 'aria-label': '返回人格包', onClick: goBack }, h(Icon, { name: 'back', size: 14 })),
                h('div', { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '管理人格包'),
                  h('div', { className: 'ai-idp-subtitle' }, mgrName + ' · 默认人格只读，自定义人格包可编辑')
                )
              )
              if (packMgr.status === 'loading' && !packMgr.list) {
                body = h('div', { className: 'ai-idp-loading' }, '正在读取人格包…')
              } else if (packMgr.status === 'error') {
                body = h(AlertBlock, { error: packMgr.error, allowRetry: true, busy: busy, onRetry: function () { loadPackList('') } })
              } else {
                var mgrPacks = (packMgr.list && packMgr.list.packs) || []
                var mgrConfirm = packMgr.confirming
                var mgrRows = []
                mgrPacks.forEach(function (p) {
                  var ro = !!(p.readOnly || p.isDefault || p.slug === 'default')
                  var confirmingThis = !!(mgrConfirm && mgrConfirm.slug === p.slug)
                  mgrRows.push(h('div', { key: 'mgr-' + p.slug, className: 'ai-idp-item ai-idp-pack-row', 'data-pack': p.slug },
                    h('span', { className: 'ai-idp-body' },
                      h('span', { className: 'ai-idp-line' },
                        h('span', { className: 'ai-idp-item-title' }, packDisplayName(p, p.slug)),
                        ro ? h('span', { className: 'ai-idp-tag' }, '只读') : null,
                        p.overBudget ? h('span', { className: 'ai-idp-tag is-warn' }, '超预算') : null
                      ),
                      h('span', { className: 'ai-idp-desc' }, (p.description ? p.description + ' · ' : '') + (p.blockCount || 0) + ' 块 · ' + (p.chars || 0) + ' 字符')
                    ),
                    ro ? null : h('span', { className: 'ai-idp-trail' },
                      h('button', { type: 'button', className: 'ai-idp-btn ai-idp-pack-edit', 'data-pack': p.slug, disabled: busy || sending || confirmingThis, onClick: function () { openPackForm(p.slug) } }, '编辑'),
                      h('button', { type: 'button', className: 'ai-idp-btn ai-idp-pack-del', 'data-pack': p.slug, disabled: busy || sending || confirmingThis, onClick: function () { confirmDeletePack(p.slug, p.name) } }, confirmingThis ? '删除中…' : '删除')
                    )
                  ))
                  if (confirmingThis) {
                    mgrRows.push(h('div', { key: 'mgr-confirm-' + p.slug, className: 'ai-idp-confirm', role: 'alertdialog', 'aria-label': '确认删除人格包', 'data-pack-confirm': p.slug },
                      mgrConfirm.error ? h(AlertBlock, { error: mgrConfirm.error, allowRetry: false }) : null,
                      h('span', { className: 'ai-idp-confirm-text' }, '确定删除人格包「' + packDisplayName(p, p.slug) + '」？删除后无法恢复。'),
                      h('span', { className: 'ai-idp-trail' },
                        h('button', { type: 'button', className: 'ai-idp-btn', disabled: mgrConfirm.busy, onClick: cancelDeletePack }, '取消'),
                        h('button', { type: 'button', className: 'ai-idp-btn ai-idp-btn-danger', 'data-pack': p.slug, disabled: mgrConfirm.busy, onClick: function () { doDeletePack(p.slug) } }, mgrConfirm.busy ? '删除中…' : '确认删除')
                      )
                    ))
                  }
                })
                mgrRows.push(h('button', {
                  key: 'mgr-new', type: 'button', role: 'menuitem', className: 'ai-idp-item ai-idp-new ai-idp-pack-new',
                  disabled: busy || sending, onClick: function () { openPackForm(null) },
                },
                  h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'plus', size: 14 })),
                  h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '＋ 新建人格包…')))
                ))
                body = h('div', { className: 'ai-idp-menu', role: 'menu', 'aria-label': '人格包管理' },
                  packMgr.notice ? h('div', { className: 'ai-idp-note-ok', role: 'status', 'aria-live': 'polite' }, packMgr.notice) : null,
                  mgrRows
                )
              }
              footer = h('footer', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }),
                h('span', {}, '人格包只影响说话方式，不改身份与记忆；已开始的对话不受影响。'))
            } else if (ui.view === 'packform') {
              var pfEdit = packForm.mode === 'edit'
              var pfChars = 0
              for (var pi = 0; pi < packForm.blocks.length; pi++) pfChars += String(packForm.blocks[pi].text || '').length
              var pfMax = (packMgr.list && packMgr.list.maxChars) || 0
              var pfOver = pfMax > 0 && pfChars > pfMax
              var pfDis = packForm.busy || packForm.loading
              header = h('header', { className: 'ai-idp-header' },
                h('button', { type: 'button', className: 'ai-idp-back', 'aria-label': '返回人格包列表', disabled: packForm.busy, onClick: goBack }, h(Icon, { name: 'back', size: 14 })),
                h('div', { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, pfEdit ? '编辑人格包' : '新建人格包'),
                  h('div', { className: 'ai-idp-subtitle' }, '按顺序拼接各积木块，作为说话方式注入')
                )
              )
              body = packForm.loading
                ? h('div', { className: 'ai-idp-loading' }, '正在读取人格包…')
                : h('form', { className: 'ai-idp-form ai-idp-packform', onSubmit: submitPackForm, noValidate: true },
                    h('label', { className: 'ai-idp-field' },
                      h('span', { className: 'ai-idp-field-label' }, h('span', {}, '用途备注'), h('span', {}, '可选 · 这类对话做什么用 / 什么场景用')),
                      h('input', { className: 'ai-idp-input', name: 'pack-description', type: 'text', autoComplete: 'off', value: packForm.description, disabled: pfDis,
                        onChange: function (e) { patchPackForm({ description: e.target.value }) } })
                    ),
                    h('label', { className: 'ai-idp-field' },
                      h('span', { className: 'ai-idp-field-label' }, h('span', {}, '名称'), h('span', {}, '必填')),
                      h('input', { className: 'ai-idp-input', name: 'pack-name', type: 'text', autoComplete: 'off', value: packForm.name, disabled: pfDis,
                        onChange: function (e) { patchPackForm({ name: e.target.value }) } })
                    ),
                    packForm.blocks.map(function (b, i) {
                      return h('div', { key: 'blk-' + i, className: 'ai-idp-field ai-idp-block', 'data-block': String(i) },
                        h('span', { className: 'ai-idp-field-label' },
                          h('input', { className: 'ai-idp-input ai-idp-block-file', name: 'block-file-' + i, type: 'text', autoComplete: 'off', spellCheck: 'false', value: b.file, disabled: pfDis,
                            'aria-label': '积木文件名 ' + (i + 1), onChange: function (e) { patchBlock(i, { file: e.target.value }) } })
                        ),
                        h('textarea', { className: 'ai-idp-textarea ai-idp-block-text', name: 'block-text-' + i, rows: 4, value: b.text, disabled: pfDis,
                          'aria-label': '积木内容 ' + (i + 1), onChange: function (e) { patchBlock(i, { text: e.target.value }) } }),
                        h('span', { className: 'ai-idp-actions' },
                          h('button', { type: 'button', className: 'ai-idp-btn ai-idp-block-up', disabled: pfDis || i === 0, onClick: function () { moveBlock(i, -1) } }, '上移'),
                          h('button', { type: 'button', className: 'ai-idp-btn ai-idp-block-down', disabled: pfDis || i === packForm.blocks.length - 1, onClick: function () { moveBlock(i, 1) } }, '下移'),
                          h('button', { type: 'button', className: 'ai-idp-btn ai-idp-block-del', disabled: pfDis || packForm.blocks.length <= 1, onClick: function () { removeBlock(i) } }, '删除')
                        )
                      )
                    }),
                    h('div', { className: 'ai-idp-actions' },
                      h('button', { type: 'button', className: 'ai-idp-btn ai-idp-block-add', disabled: pfDis, onClick: addBlock }, '＋ 添加积木')
                    ),
                    h('span', { className: 'ai-idp-hint ai-idp-charcount' + (pfOver ? ' is-error' : ''), role: 'status' },
                      '共 ' + pfChars + (pfMax ? ' / ' + pfMax : '') + ' 字符' + (pfOver ? '（超出预算，保存后会被截断）' : '')),
                    packForm.error ? h('div', { className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, errorDetail(packForm.error)) : null,
                    h('div', { className: 'ai-idp-actions' },
                      h('button', { type: 'button', className: 'ai-idp-btn', disabled: packForm.busy, onClick: goBack }, '取消'),
                      h('button', { type: 'submit', className: 'ai-idp-btn ai-idp-btn-primary', disabled: pfDis || sending }, packForm.busy ? '保存中…' : (pfEdit ? '保存' : '创建'))
                    )
                  )
              footer = h('footer', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }),
                h('span', {}, '文件名以 .md 结尾，可用 blocks/a.md 形式的子目录；保存失败时输入会保留。'))            } else if (ui.view === 'anchor') {
              header = h(
                'header',
                { className: 'ai-idp-header' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'ai-idp-back',
                    'aria-label': '返回身份选项',
                    onClick: function () { setUi(function (u) { return Object.assign({}, u, { view: 'main', saveError: null, busy: null }) }) },
                  },
                  h(Icon, { name: 'back', size: 14 })
                ),
                h(
                  'div',
                  { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '接续旧对话'),
                  h('div', { className: 'ai-idp-subtitle' }, '只继承旧对话的身份并记录锚点，不迁移聊天记录')
                )
              )
              if (failed || reading) {
                body = failed
                  ? h(AlertBlock, { error: snap.error, allowRetry: true, busy: busy, onRetry: function () { doFetch(true) } })
                  : h('div', { className: 'ai-idp-loading' }, '正在读取旧对话锚点…')
              } else if (data) {
                body = renderAnchorBody(data, busy)
              }
              footer = h(
                'footer',
                { className: 'ai-idp-footer' },
                h(Icon, { name: 'info', size: 12 }),
                h('span', {}, '新会话只继承身份并保存 anchor_id；不会复制旧聊天记录。按锚点过滤记忆需 provider 另行支持。')
              )
            } else if (ui.view === 'anchorDetail') {
              var det = anchorState.detail
              var detData = det && det.data
              var detTitle = detData ? (detData.title || detData.label || detData.shortId || detData.anchorId) : ''
              var detName = detData ? (detData.identityName || detData.identityId || '未知身份') : ''
              header = h(
                'header',
                { className: 'ai-idp-header' },
                h('button', { type: 'button', className: 'ai-idp-back', 'aria-label': '返回旧对话列表', onClick: goBack }, h(Icon, { name: 'back', size: 14 })),
                h('div', { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '接续旧对话'),
                  h('div', { className: 'ai-idp-subtitle' }, detName)
                )
              )
              var detEls = []
              if (det && det.status === 'loading') {
                detEls.push(h('div', { key: 'det-loading', className: 'ai-idp-loading' }, '正在读取对话摘要…'))
              } else if (det && det.status === 'error') {
                detEls.push(h(AlertBlock, { key: 'det-error', error: det.error, allowRetry: true, busy: false, onRetry: function () { openAnchorDetail(det.anchorId) } }))
              } else if (detData) {
                if (anchorState.error) detEls.push(h(AlertBlock, { key: 'det-local-err', error: anchorState.error, allowRetry: false }))
                detEls.push(h('div', { key: 'det-head', className: 'ai-idp-detail-head' },
                  h('div', { className: 'ai-idp-detail-title' }, detTitle),
                  detData.time || detData.lastActive
                    ? h('time', { className: 'ai-idp-anchor-time', dateTime: detData.lastActive || detData.time }, formatTime(detData.lastActive || detData.time))
                    : null
                ))
                detEls.push(h('div', { key: 'det-meta', className: 'ai-idp-detail-meta' },
                  h('span', { className: 'ai-idp-tag' }, detName),
                  detData.archived === true ? h('span', { className: 'ai-idp-tag' }, '已归档') : null,
                  detData.status === 'stale' ? h('span', { className: 'ai-idp-tag is-warn' }, '锚点不可用') : null
                ))
                if (detData.gist) detEls.push(h('div', { key: 'det-gist', className: 'ai-idp-detail-gist' }, String(detData.gist)))
                if (Array.isArray(detData.trunks) && detData.trunks.length) {
                  var trunkEls = detData.trunks.map(function (tr, ti) {
                    return h('div', { key: 'det-trunk-' + ti, className: 'ai-idp-detail-trunk ai-idp-detail-trunk-' + tr.role },
                      h('span', { className: 'ai-idp-detail-trunk-role' }, tr.role === 'user' ? '用户' : (detName || '助手')),
                      h('span', { className: 'ai-idp-detail-trunk-text' }, String(tr.text))
                    )
                  })
                  detEls.push(h('div', { key: 'det-trunks', className: 'ai-idp-detail-trunks' }, trunkEls))
                }
                var detSucc = anchorSuccessorText(detData)
                if (detSucc) detEls.push(h('div', { key: 'det-succ', className: 'ai-idp-anchor-reason' }, detSucc))
                if (detData.status !== 'stale') {
                  detEls.push(h('label', { key: 'det-confirm', className: 'ai-idp-detail-confirm' },
                    h('input', {
                      type: 'checkbox',
                      name: 'anchor-detail-confirm',
                      checked: !!anchorState.detailChecked,
                      onChange: function (e) { setAnchorUi({ detailChecked: !!(e && e.target && e.target.checked), error: null }) },
                    }),
                    h('span', {}, '接续这条对话（继承「' + detName + '」的身份）')
                  ))
                }
              }
              body = h('div', { className: 'ai-idp-menu ai-idp-detail', role: 'group', 'aria-label': '旧对话详情' }, detEls)
              footer = h(
                'footer',
                { className: 'ai-idp-footer' },
                detData && detData.status !== 'stale'
                  ? h('button', {
                      type: 'button',
                      className: 'ai-idp-btn ai-idp-btn-primary',
                      disabled: ui.busy === 'save' || !anchorState.detailChecked,
                      onClick: confirmAnchorDetail,
                    }, ui.busy === 'save' ? '保存中…' : '保存并接续')
                  : h('span', {}, '这条旧对话的锚点已不可用，无法接续。')
              )
            } else if (ui.view === 'create') {
              // create view
              header = h(
                'header',
                { className: 'ai-idp-header' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'ai-idp-back',
                    'aria-label': '返回身份选项',
                    disabled: ui.busy === 'create',
                    onClick: function () { setUi(function (u) { return Object.assign({}, u, { view: 'main', formErr: null, saveError: null, busy: null }) }) },
                  },
                  h(Icon, { name: 'back', size: 14 })
                ),
                h(
                  'div',
                  { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '新建身份'),
                  h('div', { className: 'ai-idp-subtitle' }, '先建立最小档案，创建后自动选中')
                )
              )
              var formErr = ui.formErr
              body = h(
                'form',
                { className: 'ai-idp-form', onSubmit: submitCreate, noValidate: true },
                h(
                  'label',
                  { className: 'ai-idp-field' },
                  h('span', { className: 'ai-idp-field-label' }, h('span', {}, 'Slug'), h('span', {}, '唯一标识 · 可选')),
                  h('input', {
                    className: 'ai-idp-input',
                    name: 'slug',
                    type: 'text',
                    autoComplete: 'off',
                    spellCheck: 'false',
                    placeholder: '例如：reviewer（留空则由名字生成）',
                    value: form.slug,
                    disabled: ui.busy === 'create',
                    'aria-invalid': formErr && formErr.field === 'slug' ? 'true' : undefined,
                    onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { slug: v }) }) },
                  }),
                  h('span', { className: 'ai-idp-hint' }, '仅小写字母、数字和连字符；留空时由名字生成')
                ),
                h(
                  'label',
                  { className: 'ai-idp-field' },
                  h('span', { className: 'ai-idp-field-label' }, h('span', {}, '名字'), h('span', {}, '显示名称 · 必填')),
                  h('input', {
                    className: 'ai-idp-input',
                    name: 'name',
                    type: 'text',
                    autoComplete: 'off',
                    placeholder: '例如：远',
                    value: form.name,
                    disabled: ui.busy === 'create',
                    'aria-invalid': formErr && formErr.field === 'name' ? 'true' : undefined,
                    onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { name: v }) }) },
                  })
                ),
                h(
                  'label',
                  { className: 'ai-idp-field' },
                  h('span', { className: 'ai-idp-field-label' }, h('span', {}, '简介'), h('span', {}, '可选')),
                  h('input', {
                    className: 'ai-idp-input',
                    name: 'bio',
                    type: 'text',
                    autoComplete: 'off',
                    placeholder: '一句话说明这个身份的专长',
                    value: form.bio,
                    disabled: ui.busy === 'create',
                    onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { bio: v }) }) },
                  })
                ),
                h(
                  'label',
                  { className: 'ai-idp-field' },
                  h('span', { className: 'ai-idp-field-label' }, h('span', {}, '身份定义'), h('span', {}, '可选')),
                  h('textarea', {
                    className: 'ai-idp-textarea',
                    name: 'definition',
                    rows: 5,
                    autoComplete: 'off',
                    placeholder: '写下这个身份是谁、如何行事；留空表示不写定义',
                    value: form.definition,
                    disabled: ui.busy === 'create',
                    'aria-invalid': formErr && formErr.field === 'definition' ? 'true' : undefined,
                    onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { definition: v }) }) },
                  }),
                  h('span', { className: 'ai-idp-hint' }, '创建后写入定义与历史 v1（作者：用户）；可随时编辑')
                ),
                formErr
                  ? h('div', { className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, errorDetail(formErr))
                  : null,
                h(
                  'div',
                  { className: 'ai-idp-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'ai-idp-btn',
                      disabled: ui.busy === 'create',
                      onClick: function () { setUi(function (u) { return Object.assign({}, u, { view: 'main', formErr: null, saveError: null, busy: null }) }) },
                    },
                    '取消'
                  ),
                  h(
                    'button',
                    { type: 'submit', className: 'ai-idp-btn ai-idp-btn-primary', disabled: ui.busy === 'create' || sending },
                    ui.busy === 'create' ? '创建中…' : '创建并使用'
                  )
                )
              )
              footer = h(
                'footer',
                { className: 'ai-idp-footer' },
                h(Icon, { name: 'info', size: 12 }),
                h('span', {}, '新建后自动设为本次对话的待生效身份；首条消息发送前仍可更改。')
              )
            } else if (ui.view === 'edit') {
              var savingDefinition = ui.busy === 'definition'
              header = h(
                'header',
                { className: 'ai-idp-header' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'ai-idp-back',
                    'aria-label': '返回管理身份',
                    disabled: ui.busy !== null,
                    onClick: backToMainFromEdit,
                  },
                  h(Icon, { name: 'back', size: 14 })
                ),
                h(
                  'div',
                  { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '编辑身份定义'),
                  h('div', { className: 'ai-idp-subtitle' }, edit.name + ' · 当前 v' + edit.version)
                )
              )
              body = h(
                'form',
                { className: 'ai-idp-form', onSubmit: submitDefinition, noValidate: true },
                h(
                  'label',
                  { className: 'ai-idp-field' },
                  h('span', { className: 'ai-idp-field-label' }, h('span', {}, '身份定义'), h('span', {}, '多行 · 留空清除')),
                  h('textarea', {
                    className: 'ai-idp-textarea',
                    name: 'definition',
                    rows: 7,
                    autoComplete: 'off',
                    placeholder: '写下这个身份是谁、如何行事；留空保存会清除定义',
                    value: edit.definition,
                    disabled: ui.busy !== null,
                    'aria-invalid': ui.formErr && ui.formErr.field === 'definition' ? 'true' : undefined,
                    onChange: function (e) { var v = e.target.value; setEdit(function (prev) { return Object.assign({}, prev, { definition: v }) }) },
                  }),
                  h('span', { className: 'ai-idp-hint' }, '保存会新增定义版本（作者：用户）；若别处已改动需重新打开表单')
                ),
                ui.formErr
                  ? h('div', { className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, errorDetail(ui.formErr))
                  : null,
                edit.error && !ui.saveError && !ui.formErr
                  ? h('div', { className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, (edit.error.message || '身份定义或历史记录无法读取') + ' 保存前请先修复记录，或返回取消。')
                  : null,
                h(
                  'div',
                  { className: 'ai-idp-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'ai-idp-btn',
                      disabled: ui.busy !== null,
                      onClick: backToMainFromEdit,
                    },
                    '取消'
                  ),
                  h(
                    'button',
                    { type: 'submit', className: 'ai-idp-btn ai-idp-btn-primary', disabled: ui.busy !== null || sending || !!edit.error },
                    savingDefinition ? '保存中…' : '保存定义'
                  )
                )
              )
              footer = h(
                'footer',
                { className: 'ai-idp-footer' },
                h(Icon, { name: 'info', size: 12 }),
                h('span', {}, '只修改这个身份的定义，不改名字、简介或本次对话已做的选择。'),
                // v0.4.4: deletion lives only here (edit view), not on list rows.
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'ai-idp-btn ai-idp-danger',
                    'data-action': 'identity-delete-open',
                    disabled: ui.busy !== null || sending,
                    onClick: openDeleteForEdit,
                  },
                  '删除身份…'
                )
              )
            } else if (ui.view === 'proposals') {
              header = h(
                'header',
                { className: 'ai-idp-header' },
                h('button', { type: 'button', className: 'ai-idp-back', 'aria-label': '返回候选整理', onClick: backToEditFromProposals }, h(Icon, { name: 'back', size: 14 })),
                h(
                  'div',
                  { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '待审提议'),
                  h('div', { className: 'ai-idp-subtitle' }, edit.name + ' · 当前 v' + edit.version)
                )
              )
              var propBodyEls = []
              propBodyEls.push(
                h(
                  'div',
                  { key: 'tabs', className: 'ai-idp-review-tabs', role: 'tablist', 'aria-label': '待审内容' },
                  h('button', { type: 'button', role: 'tab', 'aria-selected': 'true', className: 'ai-idp-review-tab is-active', 'data-action': 'proposals-tab' }, '待审提议'),
                  h('button', { type: 'button', role: 'tab', 'aria-selected': 'false', className: 'ai-idp-review-tab', 'data-action': 'candidates-tab', disabled: prop.busy, onClick: openCandidates }, CANDIDATE_TEXT.tab)
                )
              )
              if (prop.notice) propBodyEls.push(h('div', { key: 'notice', className: 'ai-idp-note-ok', role: 'status', 'aria-live': 'polite' }, prop.notice))
              if (prop.listStatus === 'loading' && !prop.list.length) {
                propBodyEls.push(h('div', { key: 'loading', className: 'ai-idp-loading', role: 'status' }, '正在读取待审提议…'))
              } else if (prop.listStatus === 'error') {
                propBodyEls.push(h('div', { key: 'err', className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, errorDetail(prop.listError)))
              } else if (!prop.list.length) {
                propBodyEls.push(h('div', { key: 'empty', className: 'ai-idp-loading', 'data-state': 'proposals-empty' }, '暂无待审提议'))
              } else {
                propBodyEls.push(
                  h(
                    'ul',
                    { key: 'list', className: 'ai-idp-prop-list' },
                    prop.list.map(function (pr) {
                      return h(
                        'li',
                        { key: pr.id },
                        h(
                          'button',
                          { type: 'button', className: 'ai-idp-prop-row', 'data-proposal': pr.id, onClick: function () { openProposalDetail(pr.id) } },
                          h(
                            'div',
                            { className: 'ai-idp-prop-meta' },
                            h('span', {}, proposalTime(pr.at)),
                            h('span', {}, '提议者：' + (pr.author || '未知')),
                            h('span', {}, '基于 v' + pr.baseVersion),
                            pr.expired ? h('span', { className: 'ai-idp-prop-tag' }, '已过期') : null
                          ),
                          h('div', { className: 'ai-idp-prop-reason' }, pr.reason || '（未写理由）')
                        )
                      )
                    })
                  )
                )
              }
              body = h('div', { className: 'ai-idp-form' }, propBodyEls)
              footer = h('footer', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }), h('span', {}, '提议只有你接受后才会写入新定义版本；拒绝不会改动定义。'))
            } else if (ui.view === 'proposalDetail') {
              var pd = prop.detail
              var pp = pd && pd.proposal ? pd.proposal : null
              header = h(
                'header',
                { className: 'ai-idp-header' },
                h('button', { type: 'button', className: 'ai-idp-back', 'aria-label': '返回待审提议列表', disabled: prop.busy, onClick: backToProposalList }, h(Icon, { name: 'back', size: 14 })),
                h(
                  'div',
                  { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '审阅提议'),
                  h('div', { className: 'ai-idp-subtitle' }, edit.name + (pp ? ' · 基于 v' + pp.baseVersion + ' · 当前 v' + pd.currentVersion : ''))
                )
              )
              var pdEls = []
              if (prop.detailStatus === 'loading') {
                pdEls.push(h('div', { key: 'loading', className: 'ai-idp-loading', role: 'status' }, '正在读取提议…'))
              } else if (prop.detailStatus === 'error' || !pp) {
                pdEls.push(h('div', { key: 'err', className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, errorDetail(prop.detailError || { code: 'DEFINITION_PROPOSAL_NOT_FOUND' })))
              } else {
                var pdEvidence = Array.isArray(pp.evidence) ? pp.evidence : []
                var pdUnverified = pdEvidence.filter(function (ev) { return !(ev && ev.verified === true) }).length
                pdEls.push(
                  h(
                    'div',
                    { key: 'panes', className: 'ai-idp-prop-panes' },
                    h('div', { className: 'ai-idp-prop-pane', 'data-pane': 'current' }, h('div', { className: 'ai-idp-prop-pane-title' }, '当前定义 v' + pd.currentVersion), h('pre', { className: 'ai-idp-prop-text' }, pd.currentDefinition || '（空）')),
                    h('div', { className: 'ai-idp-prop-pane', 'data-pane': 'proposal' }, h('div', { className: 'ai-idp-prop-pane-title' }, '提议的新定义'), h('pre', { className: 'ai-idp-prop-text' }, pp.text || '（空）'))
                  )
                )
                pdEls.push(h('div', { key: 'meta', className: 'ai-idp-prop-section' }, '提议者：' + (pp.author || '未知') + '（自称，未验证） · ' + proposalTime(pp.at)))
                pdEls.push(h('div', { key: 'reason', className: 'ai-idp-prop-section', 'data-section': 'reason' }, '理由：' + (pp.reason || '（未写理由）')))
                pdEls.push(
                  h(
                    'div',
                    { key: 'evidence', className: 'ai-idp-prop-section', 'data-section': 'evidence' },
                    '证据：' + (pdEvidence.length ? '' : '无'),
                    pdEvidence.length
                      ? h(
                          'ul',
                          {},
                          pdEvidence.map(function (ev, i) {
                            return h(
                              'li',
                              { key: i },
                              h('span', { className: ev.verified === true ? 'ai-idp-prop-ok' : 'ai-idp-prop-warn' }, evidenceLabel(ev)),
                              '：' + (ev.quote || '') + (ev.ref ? '（' + ev.ref + '）' : '')
                            )
                          })
                        )
                      : null
                  )
                )
                if (pd.blockedReason) pdEls.push(h('div', { key: 'blocked', className: 'ai-idp-formerr', role: 'status', 'data-state': 'proposal-blocked' }, pd.blockedReason))
                if (pd.canAccept || pd.canReject) {
                  pdEls.push(
                    h(
                      'label',
                      { key: 'note', className: 'ai-idp-field' },
                      h('span', { className: 'ai-idp-field-label' }, h('span', {}, '处理备注'), h('span', {}, '可选')),
                      h('textarea', {
                        className: 'ai-idp-textarea',
                        name: 'proposal-note',
                        rows: 2,
                        autoComplete: 'off',
                        value: prop.note,
                        disabled: prop.busy,
                        onChange: function (e) { var v = e.target.value; setProp(function (p0) { return Object.assign({}, p0, { note: v }) }) },
                      })
                    )
                  )
                }
                if (prop.confirming) {
                  pdEls.push(
                    h(
                      'div',
                      { key: 'confirm', className: 'ai-idp-confirm', role: 'alertdialog', 'data-confirm': prop.confirming },
                      h('div', { className: 'ai-idp-confirm-text' }, prop.confirming === 'accept' ? '确认接受？将写入「' + edit.name + '」的新定义版本（v' + (pd.currentVersion + 1) + '，决定者：用户；版本作者仍记为提议者）。' + (pdUnverified > 0 ? '未核实证据 ' + pdUnverified + ' 条，接受前请核对原文。' : '') : '确认拒绝？该提议将标记为已拒绝，身份定义不会改动。'),
                      h(
                        'div',
                        { className: 'ai-idp-trail' },
                        h('button', { type: 'button', className: 'ai-idp-btn', 'data-action': 'proposal-confirm-cancel', disabled: prop.busy, onClick: disarmProposalDecision }, '取消'),
                        h('button', { type: 'button', className: 'ai-idp-btn ai-idp-btn-primary', 'data-action': 'proposal-confirm-yes', disabled: prop.busy || sending, onClick: decideProposal }, prop.busy ? '处理中…' : prop.confirming === 'accept' ? '确认接受' : '确认拒绝')
                      )
                    )
                  )
                }
                if (prop.decideError) pdEls.push(h('div', { key: 'decide-err', className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, errorDetail(prop.decideError)))
                if (!prop.confirming && (pd.canAccept || pd.canReject)) {
                  pdEls.push(
                    h(
                      'div',
                      { key: 'actions', className: 'ai-idp-actions' },
                      h('button', { type: 'button', className: 'ai-idp-btn', 'data-action': 'proposal-reject', disabled: prop.busy || !pd.canReject, onClick: function () { armProposalDecision('reject') } }, '拒绝'),
                      h('button', { type: 'button', className: 'ai-idp-btn ai-idp-btn-primary', 'data-action': 'proposal-accept', disabled: prop.busy || sending || !pd.canAccept, onClick: function () { armProposalDecision('accept') } }, '接受并应用')
                    )
                  )
                }
              }
              body = h('div', { className: 'ai-idp-form' }, pdEls)
              footer = h('footer', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }), h('span', {}, '接受会新增一个定义版本；取消或返回不会写入任何内容。'))
            } else if (ui.view === 'candidates') {
              var cvAll = Array.isArray(cand.list) ? cand.list : []
              var cvList = cvAll
              header = h(
                'header',
                { className: 'ai-idp-header' },
                h('button', { type: 'button', className: 'ai-idp-back', 'aria-label': '返回候选整理', disabled: cand.busy, onClick: backToEditFromCandidates }, h(Icon, { name: 'back', size: 14 })),
                h(
                  'div',
                  { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, CANDIDATE_TEXT.tab),
                  h('div', { className: 'ai-idp-subtitle' }, edit.name + ' · 当前 v' + edit.version)
                )
              )
              var cvEls = []
              cvEls.push(
                h(
                  'div',
                  { key: 'tabs', className: 'ai-idp-review-tabs', role: 'tablist', 'aria-label': '待审内容' },
                  h('button', { type: 'button', role: 'tab', 'aria-selected': 'false', className: 'ai-idp-review-tab', 'data-action': 'proposals-tab', disabled: cand.busy, onClick: openProposals }, '待审提议'),
                  h('button', { type: 'button', role: 'tab', 'aria-selected': 'true', className: 'ai-idp-review-tab is-active', 'data-action': 'candidates-tab' }, CANDIDATE_TEXT.tab)
                )
              )
              if (cand.notice) cvEls.push(h('div', { key: 'notice', className: 'ai-idp-note-ok', role: 'status', 'aria-live': 'polite' }, cand.notice))
              if (cand.status === 'loading' && !cvList.length) {
                cvEls.push(h('div', { key: 'loading', className: 'ai-idp-loading', role: 'status' }, CANDIDATE_TEXT.loading))
              } else if (cand.status === 'error') {
                cvEls.push(h('div', { key: 'err', className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, candidateErrorDetail(cand.error)))
              } else if (!cvList.length) {
                cvEls.push(h('div', { key: 'empty', className: 'ai-idp-loading', 'data-state': 'candidates-empty' }, CANDIDATE_TEXT.empty))
              } else {
                cvEls.push(
                  h(
                    'ul',
                    { key: 'list', className: 'ai-idp-cand-list' },
                    cvList.map(function (cd) {
                      var cvIsMemory = cd.kind === 'memory'
                      var cvIsSoul = cd.kind === 'soul'
                      var cvKindClass = cvIsMemory ? 'memory' : cvIsSoul ? 'soul' : 'other'
                      var cvProviderBlocked = cvIsMemory && cand.memoryProviderAvailable === false
                      var cvConfirming = cand.confirming && cand.confirming.candidateId === cd.id ? cand.confirming.action : null
                      var cvEvs = Array.isArray(cd.evidence) ? cd.evidence : []
                      var cvRow = []
                      cvRow.push(
                        h(
                          'div',
                          { key: 'head', className: 'ai-idp-cand-head' },
                          h('span', { className: 'ai-idp-cand-kind ai-idp-cand-kind-' + cvKindClass, 'data-kind': cd.kind }, candidateKindLabel(cd.kind)),
                          h('span', { className: 'ai-idp-prop-meta' }, proposalTime(cd.at) + (cd.author ? ' · 提议者：' + cd.author : ''))
                        )
                      )
                      cvRow.push(h('div', { key: 'text', className: 'ai-idp-cand-text', 'data-section': 'candidate-text' }, cd.text || ''))
                      if (cd.reason) cvRow.push(h('div', { key: 'reason', className: 'ai-idp-prop-reason', 'data-section': 'candidate-reason' }, '理由：' + cd.reason))
                      if (cvEvs.length) {
                        cvRow.push(
                          h(
                            'ul',
                            { key: 'ev', className: 'ai-idp-cand-ev', 'data-section': 'candidate-evidence' },
                            cvEvs.map(function (ev, i) {
                              return h('li', { key: i }, h('span', { className: ev && ev.verified === true ? 'ai-idp-prop-ok' : 'ai-idp-prop-warn' }, evidenceLabel(ev)), '：' + ((ev && ev.quote) || '') + (ev && ev.ref ? '（' + ev.ref + '）' : ''))
                            })
                          )
                        )
                      }
                      if (cvConfirming) {
                        cvRow.push(
                          h(
                            'div',
                            { key: 'confirm', className: 'ai-idp-confirm', role: 'alertdialog', 'data-confirm': cvConfirming, 'data-candidate-confirm': cd.id },
                            h('div', { className: 'ai-idp-confirm-text' }, cvConfirming === 'accept' ? '确认接受？将把这条' + (cvIsSoul ? '灵魂' : '记忆') + '候选写入「' + edit.name + '」。' + (cvProviderBlocked ? '未配置 provider，无法写入记忆。' : '该操作只在确认后发生。') : '确认拒绝？该候选将标记为已拒绝，不会写入任何内容。'),
                            h(
                              'div',
                              { className: 'ai-idp-trail' },
                              h('button', { type: 'button', className: 'ai-idp-btn', 'data-action': 'candidate-confirm-cancel', disabled: cand.busy, onClick: disarmCandidateDecision }, '取消'),
                              h('button', { type: 'button', className: 'ai-idp-btn ai-idp-btn-primary', 'data-action': 'candidate-confirm-yes', disabled: cand.busy || sending, onClick: confirmCandidateDecision }, cand.busy ? '处理中…' : cvConfirming === 'accept' ? CANDIDATE_TEXT.confirmAccept : CANDIDATE_TEXT.confirmReject)
                            )
                          )
                        )
                      }
                      cvRow.push(
                        h(
                          'div',
                          { key: 'actions', className: 'ai-idp-actions' },
                          h('button', { type: 'button', className: 'ai-idp-btn', 'data-action': 'candidate-reject', 'data-candidate': cd.id, disabled: cand.busy || sending || !!cand.confirming, onClick: function () { armCandidateDecision(cd.id, 'reject') } }, CANDIDATE_TEXT.reject),
                          h('button', { type: 'button', className: 'ai-idp-btn ai-idp-btn-primary', 'data-action': 'candidate-accept', 'data-candidate': cd.id, disabled: cand.busy || sending || !!cand.confirming || cvProviderBlocked, title: cvProviderBlocked ? CANDIDATE_TEXT.noProvider : undefined, onClick: function () { armCandidateDecision(cd.id, 'accept') } }, cvProviderBlocked ? CANDIDATE_TEXT.noProvider : CANDIDATE_TEXT.accept)
                        )
                      )
                      return h('li', { key: cd.id, className: 'ai-idp-cand-row', 'data-candidate-row': cd.id, 'data-kind': cd.kind }, cvRow)
                    })
                  )
                )
              }
              if (cand.decideError) cvEls.push(h('div', { key: 'decide-err', className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, candidateErrorDetail(cand.decideError)))
              body = h('div', { className: 'ai-idp-form' }, cvEls)
              footer = h('footer', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }), h('span', {}, '候选只有在你接受后才会写入；拒绝不会改动身份定义或记忆库。'))
            } else if (ui.view === 'settings') {
              header = h('header', { className: 'ai-idp-header' },
                embedded ? null : h('button', { type: 'button', className: 'ai-idp-back', 'aria-label': '关闭设置', onClick: function () { closePopover(true) } }, h(Icon, { name: 'back', size: 14 })),
                h('div', { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '设置'),
                  h('div', { className: 'ai-idp-subtitle' }, '管理身份、人格包与候选整理')
                )
              )
              var settingsItems = []
              settingsItems.push(h('div', { key: 'gl', className: 'ai-idp-group', role: 'presentation' }, '管理'))
              settingsItems.push(h('button', {
                key: 'manage-identities', type: 'button', role: 'menuitem', className: 'ai-idp-item',
                onClick: function () { setUi(function (u) { return Object.assign({}, u, { view: 'manageIdentities', saveError: null, formErr: null }) }) },
              },
                h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'user', size: 14 })),
                h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '管理身份')), h('span', { className: 'ai-idp-desc' }, '编辑身份定义或删除身份')),
                h('span', { className: 'ai-idp-trail' }, h(Icon, { name: 'right', size: 13 }))
              ))
              settingsItems.push(h('button', {
                key: 'manage-packs', type: 'button', role: 'menuitem', className: 'ai-idp-item',
                disabled: !mgrIdentityId(),
                'aria-disabled': !mgrIdentityId() ? 'true' : undefined,
                onClick: openManage,
              },
                h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'persona', size: 14 })),
                h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '管理人格包')), h('span', { className: 'ai-idp-desc' }, '创建、编辑或删除人格包')),
                h('span', { className: 'ai-idp-trail' }, h(Icon, { name: 'right', size: 13 }))
              ))
              settingsItems.push(h('button', {
                key: 'consolidate', type: 'button', role: 'menuitem', className: 'ai-idp-item',
                onClick: openConsolidatedReview,
              },
                h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'check', size: 14 })),
                h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '候选整理')), h('span', { className: 'ai-idp-desc' }, '自动整理开关、手动整理与待审列表')),
                h('span', { className: 'ai-idp-trail' }, h(Icon, { name: 'right', size: 13 }))
              ))
              body = h('div', { className: 'ai-idp-menu', role: 'menu', 'aria-label': '设置' }, settingsItems)
              footer = h('footer', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }), h('span', {}, '这些管理操作不影响本次对话已做的身份选择。'))
            } else if (ui.view === 'manageIdentities') {
              header = h('header', { className: 'ai-idp-header' },
                h('button', { type: 'button', className: 'ai-idp-back', 'aria-label': '返回设置', onClick: function () { setUi(function (u) { return Object.assign({}, u, { view: 'settings', saveError: null, formErr: null }) }) } }, h(Icon, { name: 'back', size: 14 })),
                h('div', { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '管理身份'),
                  h('div', { className: 'ai-idp-subtitle' }, '选择一个身份以编辑定义或删除')
                )
              )
              if (failed || reading) {
                body = failed
                  ? h(AlertBlock, { error: snap.error, allowRetry: true, busy: busy, onRetry: function () { doFetch(true) } })
                  : h('div', { className: 'ai-idp-loading' }, '正在读取身份…')
              } else if (data) {
                var miList = (data.identities && data.identities.items) || []
                var miItems = []
                for (var mi = 0; mi < miList.length; mi++) {
                  ;(function (it) {
                    miItems.push(h('button', {
                      key: 'mi-' + it.id, type: 'button', role: 'menuitem', className: 'ai-idp-item',
                      onClick: function () { openEdit(it) },
                    },
                      h('span', { className: 'ai-idp-avatar', 'aria-hidden': 'true' }, firstChar(it.name || it.id)),
                      h('span', { className: 'ai-idp-body' },
                        h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, it.name || it.id)),
                        it.summary ? h('span', { className: 'ai-idp-desc' }, it.summary) : null),
                      h('span', { className: 'ai-idp-trail' }, h(Icon, { name: 'right', size: 13 }))
                    ))
                  })(miList[mi])
                }
                if (ui.savedNotice) miItems.push(h('div', { key: 'saved-notice', className: 'ai-idp-saved', role: 'status', 'aria-live': 'polite' }, ui.savedNotice))
                body = miItems.length
                  ? h('div', { className: 'ai-idp-menu', role: 'menu', 'aria-label': '管理身份' }, miItems)
                  : h('div', { className: 'ai-idp-empty', role: 'status' }, '还没有身份，可先在身份菜单里新建一个。')
              }
              footer = h('footer', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }), h('span', {}, '编辑只改身份定义；删除会移除身份目录（人格/人格包/定义/本地记忆）。'))
            } else if (ui.view === 'consolidate') {
              var distSet = distUi.settings
              var distAutoOn = !!(distSet && distSet.mode && distSet.mode !== 'off')
              var distKinds = (distSet && Array.isArray(distSet.kinds)) ? distSet.kinds : []
              var distMem = distKinds.indexOf('memory') >= 0
              var distDef = distKinds.indexOf('definition') >= 0
              var distSoul = distKinds.indexOf('soul') >= 0
              var memCount = cand.id === edit.id && typeof cand.openCount === 'number' ? cand.openCount : 0
              var propCount = prop.id === edit.id && typeof prop.openCount === 'number' ? prop.openCount : 0
              header = h('header', { className: 'ai-idp-header' },
                h('button', { type: 'button', className: 'ai-idp-back', 'aria-label': '返回设置', disabled: distUi.saving || distUi.running, onClick: goBack }, h(Icon, { name: 'back', size: 14 })),
                h('div', { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '候选整理'),
                  h('div', { className: 'ai-idp-subtitle' }, '自动审阅对话，产生记忆与身份定义候选')
                )
              )
              var conEls = []
              conEls.push(h('div', { key: 'gl', className: 'ai-idp-group', role: 'presentation' }, '自动整理'))
              conEls.push(h('button', {
                key: 'auto', type: 'button', role: 'menuitemradio', 'aria-checked': distAutoOn ? 'true' : 'false',
                className: 'ai-idp-item',
                disabled: distUi.saving || !distSet,
                onClick: function () { saveDistillSettings(distAutoOn ? 'off' : 'idle', distKinds) },
              },
                h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'check', size: 14 })),
                h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '自动整理')), h('span', { className: 'ai-idp-desc' }, distAutoOn ? '已开启：会话空闲时自动审阅' : '已关闭：只在手动整理时审阅')),
                h('span', { className: 'ai-idp-trail' }, h('span', { className: 'ai-idp-tag' }, distAutoOn ? '开' : '关'))
              ))
              conEls.push(h('button', {
                key: 'run', type: 'button', role: 'menuitem', className: 'ai-idp-item ai-idp-new',
                disabled: distUi.running || sending,
                onClick: runDistillNow,
              },
                h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'history', size: 14 })),
                h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, distUi.running ? '正在整理…' : '现在整理'))),
                h('span', { className: 'ai-idp-trail' }, h(Icon, { name: 'right', size: 13 }))
              ))
              if (distUi.status === 'loading') conEls.push(h('div', { key: 'dist-loading', className: 'ai-idp-loading', role: 'status' }, '正在读取整理设置…'))
              if (distUi.status === 'error' && distUi.error) conEls.push(h('div', { key: 'dist-err', className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, errorDetail(distUi.error)))
              if (distUi.notice) conEls.push(h('div', { key: 'dist-notice', className: 'ai-idp-note-ok', role: 'status', 'aria-live': 'polite' }, distUi.notice))
              if (distUi.runNotice) conEls.push(h('div', { key: 'dist-run-notice', className: 'ai-idp-note-ok', role: 'status', 'aria-live': 'polite' }, distUi.runNotice))
              if (distUi.runError) conEls.push(h('div', { key: 'dist-run-err', className: 'ai-idp-formerr', role: 'alert', 'aria-live': 'assertive' }, errorDetail(distUi.runError)))
              conEls.push(h('div', { key: 'gl2', className: 'ai-idp-group', role: 'presentation' }, '整理哪些内容'))
              conEls.push(h('button', {
                key: 'kind-memory', type: 'button', role: 'menuitemradio', 'aria-checked': distMem ? 'true' : 'false',
                className: 'ai-idp-item',
                disabled: distUi.saving || !distSet,
                onClick: function () { saveDistillSettings(distSet ? distSet.mode : 'off', distMem ? distKinds.filter(function (k) { return k !== 'memory' }) : distKinds.concat(['memory'])) },
              },
                h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'check', size: 14 })),
                h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '记忆')), h('span', { className: 'ai-idp-desc' }, '默认开启：审阅后产生记忆候选')),
                h('span', { className: 'ai-idp-trail' }, distMem ? h(Icon, { name: 'check', size: 15, className: 'ai-idp-check' }) : null)
              ))
              conEls.push(h('button', {
                key: 'kind-definition', type: 'button', role: 'menuitemradio', 'aria-checked': distDef ? 'true' : 'false',
                className: 'ai-idp-item',
                disabled: distUi.saving || !distSet,
                onClick: function () { saveDistillSettings(distSet ? distSet.mode : 'off', distDef ? distKinds.filter(function (k) { return k !== 'definition' }) : distKinds.concat(['definition'])) },
              },
                h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'check', size: 14 })),
                h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '身份定义')), h('span', { className: 'ai-idp-desc' }, '默认关闭：开启后才对身份定义文本提修改建议')),
                h('span', { className: 'ai-idp-trail' }, distDef ? h(Icon, { name: 'check', size: 15, className: 'ai-idp-check' }) : null)
              ))
              conEls.push(h('button', {
                key: 'kind-soul', type: 'button', role: 'menuitemradio', 'aria-checked': distSoul ? 'true' : 'false',
                className: 'ai-idp-item',
                disabled: distUi.saving || !distSet,
                onClick: function () { saveDistillSettings(distSet ? distSet.mode : 'off', distSoul ? distKinds.filter(function (k) { return k !== 'soul' }) : distKinds.concat(['soul'])) },
              },
                h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'check', size: 14 })),
                h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '灵魂')), h('span', { className: 'ai-idp-desc' }, '默认关闭：开启后才对灵魂文本提修改建议')),
                h('span', { className: 'ai-idp-trail' }, distSoul ? h(Icon, { name: 'check', size: 15, className: 'ai-idp-check' }) : null)
              ))
              conEls.push(h('div', { key: 'gl3', className: 'ai-idp-group', role: 'presentation' }, '待审列表'))
              conEls.push(h('button', {
                key: 'review-memory', type: 'button', role: 'menuitem', className: 'ai-idp-item',
                disabled: !edit.id || busy || sending,
                onClick: openCandidates,
              },
                h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'check', size: 14 })),
                h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '记忆候选')), h('span', { className: 'ai-idp-desc' }, edit.id ? '待审 ' + memCount + ' 条' : '当前无可审阅身份')),
                h('span', { className: 'ai-idp-trail' }, h(Icon, { name: 'right', size: 13 }))
              ))
              conEls.push(h('button', {
                key: 'review-definition', type: 'button', role: 'menuitem', className: 'ai-idp-item',
                disabled: !edit.id || busy || sending,
                onClick: openProposals,
              },
                h('span', { className: 'ai-idp-item-icon' }, h(Icon, { name: 'user', size: 14 })),
                h('span', { className: 'ai-idp-body' }, h('span', { className: 'ai-idp-line' }, h('span', { className: 'ai-idp-item-title' }, '身份定义提议')), h('span', { className: 'ai-idp-desc' }, edit.id ? '待审 ' + propCount + ' 条' : '当前无可审阅身份')),
                h('span', { className: 'ai-idp-trail' }, h(Icon, { name: 'right', size: 13 }))
              ))
              body = h('div', { className: 'ai-idp-menu', role: 'menu', 'aria-label': '候选整理' }, conEls)
              footer = h('footer', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }), h('span', {}, '记忆默认开启；身份定义与灵魂需你主动勾选后才会提出修改建议；候选只有在你接受后才会写入。'))
            } else if (ui.view === 'deleteIdentity') {
              var delPreview = deleteUi.preview
              var delReasons = delPreview && Array.isArray(delPreview.reasons) ? delPreview.reasons : []
              var delBlocked = !!(delPreview && !delPreview.canDelete)
              var delCanConfirm = !!(delPreview && delPreview.canDelete && deleteUi.checked)
              header = h(
                'header',
                { className: 'ai-idp-header' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'ai-idp-back',
                    'aria-label': '返回编辑身份',
                    disabled: deleteUi.busy,
                    onClick: cancelDeleteIdentity,
                  },
                  h(Icon, { name: 'back', size: 14 })
                ),
                h(
                  'div',
                  { className: 'ai-idp-heading' },
                  h('div', { className: 'ai-idp-title' }, '删除身份'),
                  h('div', { className: 'ai-idp-subtitle' }, deleteUi.name + ' · ' + deleteUi.id)
                )
              )
              var delChildren = []
              delChildren.push(
                h('div', { key: 'warn', className: 'ai-idp-hint' },
                  '删除会移除身份目录（人格/人格包/定义/本地记忆）；DSH 对话记录、外部记忆 provider 不会删除。')
              )
              if (deleteUi.loading) {
                delChildren.push(h('div', { key: 'loading', className: 'ai-idp-loading', role: 'status' }, '正在检查引用…'))
              } else if (deleteUi.error) {
                delChildren.push(h(AlertBlock, { key: 'error', error: deleteUi.error, allowRetry: false }))
              } else if (delPreview) {
                if (delReasons.length > 0) {
                  delChildren.push(
                    h('ul', { key: 'reasons', className: 'ai-idp-reasons' },
                      delReasons.map(function (r, idx) {
                        return h('li', { key: 'r' + idx, className: 'ai-idp-formerr', role: 'alert' }, (r && r.message) || String(r && r.code || '引用'))
                      })
                    )
                  )
                }
                if ((delPreview.canForce || delPreview.canDetachSessions) && !delPreview.canDelete) {
                  var cf = delPreview.counts || {}
                  var nLocks = typeof cf.lockedSessions === 'number' ? cf.lockedSessions : 0
                  var nPend = typeof cf.pendingSessions === 'number' ? cf.pendingSessions : 0
                  var parts = []
                  if (nLocks > 0) parts.push(nLocks + ' 个已锁会话')
                  if (nPend > 0) parts.push(nPend + ' 个待生效选择')
                  var hintText = nLocks > 0
                    ? '有 ' + parts.join('、') + '引用；界面不会主动解绑已锁会话。删除前会先备份身份与会话锁，备份后可用 identity restore <备份ID> 恢复；如需在命令行解绑并删除，请显式使用 --detach-sessions，或先恢复身份'
                    : '有 ' + parts.join('、') + '引用；删除前会先备份身份与会话锁，备份后可用 identity restore <备份ID> 恢复；待生效选择可在命令行用 --force 解除后删除，或先恢复身份'
                  delChildren.push(
                    h('div', { key: 'forcehint', className: 'ai-idp-hint' }, hintText)
                  )
                }
                if (delPreview.canDelete) {
                  delChildren.push(
                    h('label', { key: 'confirm', className: 'ai-idp-field ai-idp-confirm' },
                      h('input', {
                        type: 'checkbox',
                        name: 'identity-delete-confirm',
                        checked: !!deleteUi.checked,
                        disabled: deleteUi.busy,
                        onChange: function (e) {
                          var checked = !!(e && e.target && e.target.checked)
                          setDeleteUi(function (d) { return Object.assign({}, d, { checked: checked }) })
                        },
                      }),
                      h('span', {}, '我已了解，删除后对话记录不再带此身份')
                    )
                  )
                }
              }
              body = h('div', { className: 'ai-idp-form' }, delChildren)
              footer = h(
                'footer',
                { className: 'ai-idp-footer' },
                h(
                  'button',
                  { type: 'button', className: 'ai-idp-btn', disabled: deleteUi.busy, onClick: cancelDeleteIdentity },
                  '取消'
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'ai-idp-btn ai-idp-btn-danger',
                    'data-action': 'identity-delete-confirm',
                    disabled: !delCanConfirm || deleteUi.busy || sending || deleteUi.loading,
                    onClick: confirmDeleteIdentity,
                  },
                  deleteUi.busy ? '删除中…' : '确认删除'
                )
              )
            }

            var popChildren = []
            if (alertErr && !(ui.view === 'main' && failed && !data)) {
              popChildren.push(
                h(AlertBlock, {
                  key: 'alert',
                  error: alertErr,
                  allowRetry: allowAlertRetry,
                  busy: busy,
                  onRetry: allowAlertRetry ? retryRef.current : undefined,
                })
              )
            }
            if (header) popChildren.push(header)
            if (body) popChildren.push(body)
            if (ui.busy === 'save') popChildren.push(h('div', { className: 'ai-idp-loading', role: 'status' }, '保存中…'))
            if (ui.busy === 'definition') popChildren.push(h('div', { className: 'ai-idp-loading', role: 'status' }, '保存中…'))
            if (footer) popChildren.push(footer)

            popEl = h(
              'div',
              {
                id: POPOVER_ID,
                ref: popRef,
                className: embedded ? 'ai-idp-pop ai-idp-pop-embedded' : 'ai-idp-pop',
                role: 'dialog',
                'aria-label': embedded ? 'Wakefile 设置' : '选择对话身份',
                'aria-modal': 'false',
                'data-view': ui.view,
                style: embedded ? undefined : { left: pos.left + 'px', top: pos.top + 'px', width: pos.width + 'px' },
                onKeyDown: onPopKeyDown,
              },
              popChildren
            )
          }

          var portalTarget = typeof document !== 'undefined' && document.body ? document.body : null
          var popRendered = null
          if (popEl) {
            if (embedded) {
              popRendered = popEl
            } else if (portalTarget && ReactDOM && typeof ReactDOM.createPortal === 'function') {
              popRendered = ReactDOM.createPortal(popEl, portalTarget)
            } else {
              popRendered = popEl
            }
          }

          if (embedded) return popRendered
          return h(React.Fragment, null, wrapper, popRendered)
        }

        // ------------------------------------------------------------------
        // v1.3.0: global settings page (no session). Replaces the old
        // session-bound SettingsSection. Prefetches `settingsSnapshot` once
        // into a module-scoped singleton store; the seven tabs render from
        // that snapshot and never re-issue an RPC on tab switch. Safe writes
        // go through the Host and refresh the store from the returned (or
        // re-fetched) snapshot.
        // ------------------------------------------------------------------
        var GLOBAL_SNAPSHOT_STORE = { status: 'idle', snapshot: null, error: null, inflight: null, listeners: [] }
        var GLOBAL_ACTIVE_ID_KEY = 'wakefile.globalActiveIdentity.v1'
        var GLOBAL_TAB_KEY = 'wakefile.globalTab.v1'
        var GLOBAL_CAPS_KEY = 'wakefile.globalCapabilities.v1'
        var GLOBAL_TABS = [
          { id: 'overview', label: '概览' },
          { id: 'identity', label: '身份' },
          { id: 'persona', label: '人格' },
          { id: 'soul', label: '灵魂' },
          { id: 'memory', label: '记忆' },
          { id: 'distill', label: '整理' },
          { id: 'session', label: '会话' },
          { id: 'connection', label: '连接' },
          { id: 'system', label: '系统' },
        ]
        var GLOBAL_CAPABILITY_ITEMS = [
          { id: 'persona', label: '人格包', desc: '决定它怎么说话（语气、称呼、精简或详细）。' },
          { id: 'memory', label: '记忆库', desc: '让新对话记得以前聊过的事，支持本地目录或 MCP 记忆服务。' },
          { id: 'soul', label: '灵魂', desc: '遇到两难时它先顾什么（长期行为原则，每次修改按版本留痕）。' },
          { id: 'distill', label: '对话整理', desc: '对话空闲或手动触发时，提炼记忆、定义或灵魂候选，等你确认后再写入。' },
        ]

        var SOUL_TEMPLATES = [
          { key: 'verify', label: '先查证再下结论', text: '先查证再下结论，不凭印象或猜测给答案。' },
          { key: 'honest', label: '不确定就直说', text: '不确定就直说，不猜、不编、不假装知道。' },
          { key: 'ask-first', label: '先问再做', text: '改文件、删除或做不可逆操作前，先问清楚再动手。' },
          { key: 'conclusion', label: '先给结论', text: '回答先给结论，再补充解释和依据。' },
          { key: 'no-decide', label: '不替我做决定', text: '涉及取舍时把选项和影响讲清楚，不替我做决定。' },
          { key: 'own-mistake', label: '做错立刻认', text: '做错了立刻承认并纠正，不找借口、不掩盖。' },
        ]

        var SOUL_GUIDE_QUESTIONS = [
          {
            name: 'soulQ1',
            label: '遇到不确定的事，它应该？',
            options: [
              { value: '不确定时直接说不确定，不猜、不编、不假装知道', label: '直接说不确定', default: true },
              { value: '不确定时给出推测，但明确标注这是推测', label: '给出推测并标明' },
            ],
          },
          {
            name: 'soulQ2',
            label: '改重要内容（文件、设置、数据）前，它应该？',
            options: [
              { value: '改重要内容前先问我确认，再动手', label: '先问我确认', default: true },
              { value: '小改动可以直接做，大改动先问', label: '小改动直接做，大改动先问' },
            ],
          },
          {
            name: 'soulQ3',
            label: '回答较长的问题时，它应该？',
            options: [
              { value: '先给结论，再补充解释和依据', label: '先给结论再解释', default: true },
              { value: '按步骤慢慢讲清楚', label: '按步骤慢慢讲' },
            ],
          },
        ]

        function gsReadCaps() {
          var raw = gsRead(GLOBAL_CAPS_KEY)
          if (!raw) return {}
          try {
            var parsed = JSON.parse(raw)
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
          } catch (ignored) { return {} }
        }
        function gsWriteCaps(caps) {
          gsWrite(GLOBAL_CAPS_KEY, JSON.stringify(caps || {}))
        }
        function computeCapabilities(s, override) {
          var v = override && typeof override === 'object' ? override : {}
          var ids = snapIdentities(s)
          var autoPersona = ids.some(function (i) { return i && Array.isArray(i.personaPacks) && i.personaPacks.some(function (p) { return !p.isDefault }) })
          var autoSoul = ids.some(function (i) { return i && i.soul && ((i.soul.version || 0) > 0 || (i.soul.legacyCount || 0) > 0 || (i.soul.versions && i.soul.versions.length)) })
          var autoMemory = ids.some(function (i) { return i && Array.isArray(i.providers) && i.providers.length > 0 })
          var autoDistill = (snapDistillCfg(s).mode && snapDistillCfg(s).mode !== 'off') || snapAudit(s).length > 0
          var b = snapBili(s).actual || {}
          var persona = v.persona === true || (v.persona === undefined && autoPersona)
          var soul = v.soul === true || (v.soul === undefined && autoSoul)
          var memory = v.memory === true || (v.memory === undefined && autoMemory)
          var distill = v.distill === true || (v.distill === undefined && autoDistill)
          return {
            persona: !!persona, soul: !!soul, memory: !!memory, distill: !!distill,
            connection: !!(memory || distill || b.configExists || (b.protectedPatterns && b.protectedPatterns.length)),
          }
        }

        function globalSubscribe(fn) {
          GLOBAL_SNAPSHOT_STORE.listeners.push(fn)
          return function () {
            var list = GLOBAL_SNAPSHOT_STORE.listeners
            for (var i = 0; i < list.length; i++) if (list[i] === fn) { list.splice(i, 1); break }
          }
        }
        function globalPublish() {
          var list = GLOBAL_SNAPSHOT_STORE.listeners.slice()
          for (var i = 0; i < list.length; i++) { try { list[i]() } catch (ignored) {} }
        }
        function globalSet(status, snapshot, error) {
          GLOBAL_SNAPSHOT_STORE.status = status
          GLOBAL_SNAPSHOT_STORE.snapshot = snapshot
          GLOBAL_SNAPSHOT_STORE.error = error
          globalPublish()
        }
        function fetchGlobalSnapshot(rpc) {
          if (GLOBAL_SNAPSHOT_STORE.status === 'ready') return Promise.resolve(GLOBAL_SNAPSHOT_STORE.snapshot)
          if (GLOBAL_SNAPSHOT_STORE.inflight) return GLOBAL_SNAPSHOT_STORE.inflight
          var p = rpcCall(rpc, 'settingsSnapshot', {}).then(function (res) {
            GLOBAL_SNAPSHOT_STORE.inflight = null
            if (res && res.ok) globalSet('ready', res.value, null)
            else globalSet('error', null, (res && res.error) || { code: 'STATE_IO_ERROR', message: '无法读取设置' })
            return GLOBAL_SNAPSHOT_STORE.snapshot
          }, function (e) {
            GLOBAL_SNAPSHOT_STORE.inflight = null
            globalSet('error', null, { code: 'STATE_IO_ERROR', message: String((e && e.message) || e || '无法读取设置') })
            return null
          })
          GLOBAL_SNAPSHOT_STORE.inflight = p
          return p
        }
        function invalidateGlobalSnapshot() {
          GLOBAL_SNAPSHOT_STORE.status = 'idle'
          GLOBAL_SNAPSHOT_STORE.snapshot = null
          GLOBAL_SNAPSHOT_STORE.error = null
        }
        function refreshGlobalSnapshot(rpc) {
          invalidateGlobalSnapshot()
          return fetchGlobalSnapshot(rpc)
        }

        function gsRead(key) {
          var ls = catalogStorage()
          if (!ls) return null
          try { return ls.getItem(key) } catch (ignored) { return null }
        }
        function gsWrite(key, value) {
          var ls = catalogStorage()
          if (!ls) return
          try { ls.setItem(key, value) } catch (ignored) { /* quota / privacy mode */ }
        }

        function snapIdentities(s) { return (s && Array.isArray(s.identities)) ? s.identities : [] }
        function snapIdentity(s, id) {
          var list = snapIdentities(s)
          for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return list[i]
          return null
        }
        function snapDistillCfg(s) { return (s && s.distill && s.distill.config) || {} }
        function snapDistillSpecs(s) { return (s && s.distill && Array.isArray(s.distill.specs)) ? s.distill.specs : [] }
        function snapAudit(s) { return (s && s.distill && Array.isArray(s.distill.audit)) ? s.distill.audit : [] }
        function snapBackups(s) { return (s && Array.isArray(s.backups)) ? s.backups : [] }
        function snapWakeSpec(s) { return (s && s.wakeSpec) || { includes: [], labels: {}, defaultInclude: [], defaultMaxChars: 2400 } }
        function snapBili(s) { return (s && s.bili) || { envOff: false, adapterEnabled: true, protectedPatterns: [] } }
        function snapPaths(s) { return (s && s.paths) || { home: '', identitiesDir: '', stateDir: '' } }
        function snapIbyWs(s) { return (s && s.identityByWorkspace) || {} }
        function snapSelector(s) { return !!(s && s.newSessionSelector) }

        function providerTrustLabel(trust) {
          if (trust === 'trusted') return '已信任'
          if (trust === 'untrusted') return '未信任'
          if (trust === 'config_changed') return '配置已变更'
          return '未知'
        }
        function providerTypeLabel(type) {
          if (type === 'local') return '本地'
          if (type === 'mcp') return 'MCP'
          return type ? String(type) : '无'
        }

        function GlobalSettings(props) {
          var rpc = props && props.rpc
          var snapState = useState(function () {
            var ready = GLOBAL_SNAPSHOT_STORE.status === 'ready'
            return { status: ready ? 'ready' : 'loading', snapshot: ready ? GLOBAL_SNAPSHOT_STORE.snapshot : null, error: null }
          })
          var snap = snapState[0]
          var setSnap = snapState[1]
          var uiState = useState(function () {
            return {
              tab: gsRead(GLOBAL_TAB_KEY) || 'overview',
              activeId: gsRead(GLOBAL_ACTIVE_ID_KEY) || '',
              busy: null,
              notice: '',
              error: null,
              form: null,
              history: null,
            }
          })
          var ui = uiState[0]
          var setUi = uiState[1]
          var mountedRef = useRef(true)
          var runPickerState = useState(function () {
            return { open: false, loading: false, error: null, sessions: [], selected: '' }
          })
          var runPicker = runPickerState[0]
          var setRunPicker = runPickerState[1]

          useEffect(function () {
            mountedRef.current = true
            acquireStyle()
            var onSnap = function () {
              if (!mountedRef.current) return
              setSnap({ status: GLOBAL_SNAPSHOT_STORE.status, snapshot: GLOBAL_SNAPSHOT_STORE.snapshot, error: GLOBAL_SNAPSHOT_STORE.error })
            }
            var off = globalSubscribe(onSnap)
            fetchGlobalSnapshot(rpc)
            return function () { mountedRef.current = false; if (off) off(); releaseStyle() }
          }, [rpc])

          var identities = snapIdentities(snap.snapshot)
          var activeId = ui.activeId && snapIdentity(snap.snapshot, ui.activeId) ? ui.activeId : (identities.length ? identities[0].id : '')
          var activeIdentity = activeId ? snapIdentity(snap.snapshot, activeId) : null
          var capsState = useState(function () { return gsReadCaps() })
          var capsOverride = capsState[0]
          var setCapsOverride = capsState[1]
          var caps = computeCapabilities(snap.snapshot, capsOverride)
          var reviewState = useState(function () {
            return { loading: false, error: null, candidates: [], proposals: [], proposalCount: 0 }
          })
          var review = reviewState[0]
          var setReview = reviewState[1]

          function patchUi(patch) {
            setUi(function (prev) { return Object.assign({}, prev, patch) })
          }

          function runAction(key, promiseFactory) {
            patchUi({ busy: key, error: null })
            return Promise.resolve()
              .then(promiseFactory)
              .then(function () { patchUi({ busy: null }) })
              .catch(function (e) {
                patchUi({ busy: null, error: e || { code: 'STATE_IO_ERROR', message: '操作失败' } })
              })
          }

          function refreshReview() {
            if (!activeId) {
              setReview({ loading: false, error: null, candidates: [], proposals: [], proposalCount: 0 })
              return Promise.resolve()
            }
            setReview(function (prev) { return Object.assign({}, prev, { loading: true, error: null }) })
            return Promise.all([
              rpcCall(rpc, 'listCandidates', { identityId: activeId }),
              rpcCall(rpc, 'listDefinitionProposals', { identityId: activeId }),
            ]).then(function (rs) {
              var a = rs[0]
              var b = rs[1]
              if (!a || !a.ok) throw (a && a.error) || { message: '候选读取失败' }
              if (!b || !b.ok) throw (b && b.error) || { message: '定义提议读取失败' }
              setReview({
                loading: false,
                error: null,
                candidates: (a.value && a.value.candidates) || [],
                proposals: (b.value && b.value.proposals) || [],
                proposalCount: (b.value && b.value.openCount) || 0,
              })
            }).catch(function (e) {
              setReview({ loading: false, error: e || { message: '待审列表读取失败' }, candidates: [], proposals: [], proposalCount: 0 })
            })
          }

          useEffect(function () {
            if (snap.status === 'ready' && activeId) refreshReview()
          }, [rpc, activeId, snap.status])

          function decideGlobalCandidate(candidateId, action) {
            patchUi({ busy: 'decideCandidate', error: null, notice: '' })
            rpcCall(rpc, 'decideCandidate', { identityId: activeId, candidateId: candidateId, action: action })
              .then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { message: '候选处理失败' }
                var applied = res.value && res.value.candidate ? res.value.candidate.applied : null
                var note = action === 'accept' ? '已接受候选' : '已拒绝候选'
                if (action === 'accept' && applied && typeof applied.soul_version === 'number') note += '，灵魂版本更新为 v' + applied.soul_version
                patchUi({ busy: null, notice: note })
                return refreshGlobalSnapshot(rpc).then(function () { return refreshReview() })
              })
              .catch(function (e) { patchUi({ busy: null, error: e || { message: '候选处理失败' } }) })
          }

          function decideGlobalProposal(proposalId, action) {
            patchUi({ busy: 'decideProposal', error: null, notice: '' })
            rpcCall(rpc, 'decideDefinitionProposal', { identityId: activeId, proposalId: proposalId, action: action })
              .then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { message: '定义提议处理失败' }
                patchUi({ busy: null, notice: action === 'accept' ? '已接受身份定义修改' : '已拒绝身份定义修改' })
                return refreshGlobalSnapshot(rpc).then(function () { return refreshReview() })
              })
              .catch(function (e) { patchUi({ busy: null, error: e || { message: '定义提议处理失败' } }) })
          }

          function setTab(id) {
            if (id !== 'capabilities' && !isTabVisible(id)) id = 'overview'
            gsWrite(GLOBAL_TAB_KEY, id)
            patchUi({ tab: id, notice: '', error: null, form: null })
          }

          function isTabVisible(id) {
            if (id === 'overview' || id === 'identity' || id === 'session' || id === 'system') return true
            if (id === 'capabilities') return true
            if (id === 'persona') return !!caps.persona
            if (id === 'soul') return !!caps.soul
            if (id === 'memory') return !!caps.memory
            if (id === 'distill') return !!caps.distill
            if (id === 'connection') return !!caps.connection
            return false
          }
          function enableCapability(id) {
            var next = Object.assign({}, capsOverride || {})
            next[id] = true
            setCapsOverride(next)
            gsWriteCaps(next)
            patchUi({ tab: id === 'persona' || id === 'memory' || id === 'distill' ? id : (id === 'soul' ? 'soul' : 'overview'), notice: '', error: null, form: null })
          }
          function disableCapability(id) {
            var next = Object.assign({}, capsOverride || {})
            next[id] = false
            setCapsOverride(next)
            gsWriteCaps(next)
            patchUi({ tab: ui.tab === id ? 'overview' : ui.tab, notice: '', error: null, form: null })
          }

          useEffect(function () {
            if (snap.status !== 'ready') return
            if (ui.tab !== 'capabilities' && !isTabVisible(ui.tab)) patchUi({ tab: 'overview' })
          }, [snap.status, ui.tab, caps.persona, caps.soul, caps.memory, caps.distill, caps.connection])

          function openRunPicker() {
            setRunPicker({ open: true, loading: true, error: null, sessions: [], selected: '' })
            rpcCall(rpc, 'listDistillSessions', {})
              .then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '会话列表读取失败' }
                var rows = (res.value && res.value.sessions) || []
                setRunPicker({ open: true, loading: false, error: null, sessions: rows, selected: rows.length ? rows[0].sessionId : '' })
              })
              .catch(function (e) {
                setRunPicker({ open: true, loading: false, error: e || { message: '会话列表读取失败' }, sessions: [], selected: '' })
              })
          }

          function runDistillForPickedSession() {
            if (!runPicker.selected) return
            patchUi({ busy: 'runDistill', error: null, notice: '' })
            var runPayload = { sessionId: runPicker.selected }
            if (activeId) runPayload.identityId = activeId
            rpcCall(rpc, 'runDistillNow', runPayload)
              .then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '整理失败' }
                var v = res.value || {}
                if (v.ok) {
                  patchUi({ busy: null, notice: '整理已运行，候选在下方待审列表' })
                } else {
                  patchUi({ busy: null, notice: '没有整理：「' + (v.reason || 'unknown') + '」' })
                }
                return refreshGlobalSnapshot(rpc).then(function () { return refreshReview() })
              })
              .catch(function (e) {
                patchUi({ busy: null, error: e || { code: 'STATE_IO_ERROR', message: '整理失败' } })
              })
          }

          function chooseIdentity(id) {
            gsWrite(GLOBAL_ACTIVE_ID_KEY, id)
            patchUi({ activeId: id, notice: '', error: null, form: null })
          }

          function openHistory(identityId) {
            patchUi({ history: { identityId: identityId, loading: true, error: null, versions: [] }, form: null, error: null })
            rpcCall(rpc, 'listDefinitionHistory', { identityId: identityId }).then(function (res) {
              if (!mountedRef.current) return
              if (!res || !res.ok) {
                patchUi({ history: { identityId: identityId, loading: false, error: (res && res.error) || { code: 'STATE_IO_ERROR', message: '定义历史读取失败' }, versions: [] } })
                return
              }
              patchUi({ history: { identityId: identityId, loading: false, error: null, versions: (res.value && res.value.versions) || [] } })
            }, function (e) {
              if (mountedRef.current) patchUi({ history: { identityId: identityId, loading: false, error: e || { code: 'STATE_IO_ERROR', message: '定义历史读取失败' }, versions: [] } })
            })
          }

          function revertDefinitionAction(identityId, expectVersion, targetVersion) {
            return runAction('revertDefinition', function () {
              return rpcCall(rpc, 'revertDefinition', { identityId: identityId, expectVersion: expectVersion, targetVersion: targetVersion }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '定义回滚失败' }
                if (res.value) globalSet('ready', res.value, null)
                patchUi({ notice: '定义已回滚到 v' + targetVersion + '（生成新版本）', form: null, history: null })
              })
            })
          }

          function exportIdentityAction(identityId) {
            return runAction('exportIdentity', function () {
              return rpcCall(rpc, 'exportIdentity', { identityId: identityId }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '导出失败' }
                if (res.value && res.value.snapshot) globalSet('ready', res.value.snapshot, null)
                patchUi({ notice: '已导出 ' + res.value.fileCount + ' 个文件到 ' + res.value.directory })
              })
            })
          }

          function importIdentityAction(packagePath, asName) {
            return runAction('importIdentity', function () {
              var payload = { packagePath: packagePath }
              if (asName) payload.as = asName
              return rpcCall(rpc, 'importIdentity', payload).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '导入失败' }
                if (res.value && res.value.snapshot) {
                  globalSet('ready', res.value.snapshot, null)
                  gsWrite(GLOBAL_ACTIVE_ID_KEY, res.value.identityId)
                  patchUi({ notice: '已导入身份「' + res.value.identityId + '」', form: null, activeId: res.value.identityId })
                } else {
                  patchUi({ notice: '已导入身份', form: null })
                  return refreshGlobalSnapshot(rpc)
                }
              })
            })
          }

          function restoreBackupAction(backupId) {
            return runAction('restoreBackup', function () {
              return rpcCall(rpc, 'restoreIdentityBackup', { backupId: backupId }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '恢复备份失败' }
                if (res.value) globalSet('ready', res.value, null)
                patchUi({ notice: '回收站备份已恢复', form: null })
              })
            })
          }

          function deleteBackupAction(backupId) {
            return runAction('deleteBackup', function () {
              return rpcCall(rpc, 'deleteIdentityBackup', { backupId: backupId, confirm: backupId }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '清除备份失败' }
                if (res.value) globalSet('ready', res.value, null)
                patchUi({ notice: '回收站备份已清除', form: null })
              })
            })
          }

          function saveDefinition(identityId, expectVersion, text) {
            return runAction('saveDefinition', function () {
              return rpcCall(rpc, 'setDefinition', { identityId: identityId, definition: text, expectVersion: expectVersion }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '保存定义失败' }
                patchUi({ notice: '定义已保存（版本 ' + (res.value && res.value.version) + '）', form: null })
                return refreshGlobalSnapshot(rpc)
              })
            })
          }

          function createIdentity(name, definition, slug) {
            return runAction('createIdentity', function () {
              var payload = { name: name, definition: definition || undefined }
              if (slug) payload.slug = slug
              return rpcCall(rpc, 'createIdentity', payload).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '新建身份失败' }
                var createdId = res.value && res.value.createdIdentityId
                var nextSnap = res.value && res.value.snapshot ? res.value.snapshot : null
                if (nextSnap) {
                  globalSet('ready', nextSnap, null)
                  if (createdId) gsWrite(GLOBAL_ACTIVE_ID_KEY, createdId)
                  patchUi({ notice: '已新建身份', form: null, activeId: createdId || '' })
                } else {
                  patchUi({ notice: '已新建身份', form: null })
                  return refreshGlobalSnapshot(rpc)
                }
              })
            })
          }

          function deleteIdentity(identityId) {
            return runAction('deleteIdentity', function () {
              return rpcCall(rpc, 'deleteIdentity', { identityId: identityId, confirm: identityId }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '删除身份失败' }
                patchUi({ notice: '已删除身份', form: null, activeId: '' })
                return refreshGlobalSnapshot(rpc)
              })
            })
          }

          function copyDefaultPack(identityId) {
            return runAction('copyPack', function () {
              return rpcCall(rpc, 'copyPersonaPack', { identityId: identityId }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '复制人格包失败' }
                patchUi({ notice: '已复制为自定义人格包', form: null })
                return refreshGlobalSnapshot(rpc)
              })
            })
          }

          function createPack(identityId, name, description, text) {
            return runAction('createPack', function () {
              return rpcCall(rpc, 'createPersonaPack', {
                identityId: identityId,
                name: name,
                description: description || undefined,
                blocks: [{ file: '00.md', text: text }],
              }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '新建人格包失败' }
                patchUi({ notice: '已新建人格包', form: null })
                return refreshGlobalSnapshot(rpc)
              })
            })
          }

          function deletePack(identityId, slug) {
            return runAction('deletePack', function () {
              return rpcCall(rpc, 'deletePersonaPack', { identityId: identityId, slug: slug }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '删除人格包失败' }
                patchUi({ notice: '已删除人格包', form: null })
                return refreshGlobalSnapshot(rpc)
              })
            })
          }

          function editPack(identityId, slug) {
            runAction('loadPack', function () {
              return rpcCall(rpc, 'getPersonaPack', { identityId: identityId, personaPack: slug }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '读取人格包失败' }
                patchUi({ form: { kind: 'editPack', identityId: identityId, slug: slug, detail: res.value } })
              })
            })
          }

          function savePackEdit(form, name, description, blocks) {
            return runAction('updatePack', function () {
              return rpcCall(rpc, 'updatePersonaPack', {
                identityId: form.identityId,
                slug: form.slug,
                name: name,
                description: description,
                blocks: blocks,
              }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '保存人格包失败' }
                patchUi({ notice: '已保存人格包', form: null })
                return refreshGlobalSnapshot(rpc)
              })
            })
          }

          function saveGlobal(patch, notice) {
            return runAction('saveGlobal', function () {
              return rpcCall(rpc, 'setGlobalSettings', patch).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '保存设置失败' }
                if (res.value) globalSet('ready', res.value, null)
                patchUi({ notice: notice || '已保存', form: null })
              })
            })
          }

          function setDefaultProviderAction(identityId, provider) {
            return runAction('setDefaultProvider', function () {
              return rpcCall(rpc, 'setDefaultProvider', { identityId: identityId, provider: provider }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '设置默认 provider 失败' }
                if (res.value) globalSet('ready', res.value, null)
                patchUi({ notice: '已设为默认 provider' })
              })
            })
          }

          function setProviderTrustAction(identityId, provider, trusted) {
            return runAction('setProviderTrust', function () {
              return rpcCall(rpc, 'setProviderTrust', { identityId: identityId, provider: provider, trusted: trusted }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '更新 provider 信任失败' }
                if (res.value) globalSet('ready', res.value, null)
                patchUi({ notice: trusted ? '已信任该 provider' : '已撤销信任' })
              })
            })
          }

          function setAnchorMemoryAction(identityId, anchorMemory) {
            return runAction('setAnchorMemory', function () {
              return rpcCall(rpc, 'setAnchorMemory', { identityId: identityId, anchorMemory: anchorMemory }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '更新锚点记忆失败' }
                if (res.value) globalSet('ready', res.value, null)
                patchUi({ notice: anchorMemory === 'chain' ? '已开启锚点链记忆' : '已关闭锚点记忆' })
              })
            })
          }

          function setWakeSettingsAction(identityId, include, maxChars, onError) {
            return runAction('setWakeSettings', function () {
              return rpcCall(rpc, 'setWakeSettings', {
                identityId: identityId, include: include, maxChars: maxChars, onError: onError,
              }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '保存 Wake 注入设置失败' }
                if (res.value) globalSet('ready', res.value, null)
                patchUi({ notice: '已保存 Wake 注入设置', form: null })
              })
            })
          }

          function writeSoulAction(identityId, entries, reason, notice) {
            var idn = snapIdentity(snap.snapshot, identityId)
            var expectVersion = idn && idn.soul && typeof idn.soul.version === 'number' ? idn.soul.version : 0
            return runAction('writeSoul', function () {
              var send = (entries || []).map(function (e) {
                return { id: e.id, text: e.text, added_at: e.addedAt || e.added_at, source: e.source || 'user' }
              })
              return rpcCall(rpc, 'writeSoul', { identityId: identityId, expectVersion: expectVersion, entries: send, reason: reason || undefined })
                .then(function (res) {
                  if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '保存灵魂失败' }
                  if (res.value) globalSet('ready', res.value, null)
                  patchUi({ notice: notice || '已保存灵魂新版本', form: null })
                })
            })
          }

          function decideCandidate(identityId, candidateId, action) {
            return runAction('decideCandidate', function () {
              return rpcCall(rpc, 'decideCandidate', { identityId: identityId, candidateId: candidateId, action: action }).then(function (res) {
                if (!res || !res.ok) throw (res && res.error) || { code: 'STATE_IO_ERROR', message: '处理候选失败' }
                patchUi({ notice: action === 'accept' ? '已接受候选' : '已拒绝候选' })
                return refreshGlobalSnapshot(rpc)
              })
            })
          }

          // ------------------------------------------------------------------
          // tab bodies (pure render from snapshot + actions)
          // ------------------------------------------------------------------
          function renderTabBar() {
            var tabs = []
            for (var i = 0; i < GLOBAL_TABS.length; i++) {
              var t = GLOBAL_TABS[i]
              if (!isTabVisible(t.id)) continue
              tabs.push(h(
                'button',
                {
                  key: t.id,
                  type: 'button',
                  className: 'ai-idp-review-tab' + (ui.tab === t.id ? ' is-active' : ''),
                  'aria-pressed': ui.tab === t.id ? 'true' : 'false',
                  onClick: function (id) { return function () { setTab(id) } }(t.id),
                },
                t.label
              ))
            }
            var allOn = caps.persona && caps.soul && caps.memory && caps.distill
            tabs.push(h(
              'button',
              {
                key: 'capabilities',
                type: 'button',
                className: 'ai-idp-edit',
                style: { marginLeft: 'auto', alignSelf: 'center' },
                onClick: function () { setTab('capabilities') },
              },
              allOn ? '能力' : '＋ 添加能力'
            ))
            return h('div', { className: 'ai-idp-review-tabs', role: 'tablist', style: { flexWrap: 'wrap' } }, tabs)
          }

          function renderIdentityPicker() {
            if (!identities.length) {
              return h('div', { className: 'ai-idp-empty' }, '暂无身份。可在下方「新建身份」创建第一个身份。')
            }
            var opts = identities.map(function (idn) {
              return h('option', { key: idn.id, value: idn.id }, (idn.name || idn.id) + (idn.valid === false ? '（无效）' : ''))
            })
            return h(
              'div',
              { className: 'ai-idp-field' },
              h('label', { className: 'ai-idp-field-label' }, '当前身份', h('span', {}, '本地记忆 · 默认最近使用')),
              h(
                'select',
                {
                  className: 'ai-idp-input',
                  value: activeId,
                  onChange: function (ev) { chooseIdentity(ev.target.value) },
                },
                opts
              )
            )
          }

          function soulActionLabel(action) {
            if (action === 'accept') return '接受整理候选'
            if (action === 'revert') return '回滚旧版'
            if (action === 'migrate') return '导入旧 soul'
            if (action === 'edit') return '用户编辑'
            return String(action || '')
          }

          function soulVersionLabel(v) {
            if (!v) return '无灵魂版本'
            return v + ' 条原则 · 待确认后生效'
          }

          function renderOverviewTab() {
            if (!identities.length) {
              return h(
                'div',
                { className: 'ai-idp-body' },
                h('div', { className: 'ai-idp-item-title', style: { fontSize: '18px', marginBottom: '6px' } }, '欢迎使用 Wakefile'),
                h('div', { className: 'ai-idp-desc' }, 'Wakefile 管理这台电脑上的 AI 身份库。先建一个身份，人格、记忆、灵魂可以以后按需添加。'),
                h('div', { className: 'ai-idp-actions', style: { justifyContent: 'flex-start', marginTop: '12px' } },
                  h('button', { type: 'button', className: 'ai-idp-btn-primary', onClick: function () { patchUi({ tab: 'identity', form: { kind: 'createIdentity' }, notice: '', error: null }) } }, '新建第一个身份'),
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { setTab('system') } }, '导入身份包')
                )
              )
            }
            var pending = (review.candidates ? review.candidates.length : 0) + (review.proposalCount || 0)
            var warns = []
            identities.forEach(function (idn) {
              if (idn.valid === false) warns.push(h('div', { key: 'warn-' + idn.id, className: 'ai-idp-confirm-text', style: { color: '#e8a6a6' } }, '「' + (idn.name || idn.id) + '」的身份记录损坏：' + ((idn.error && idn.error.message) || '无法读取')))
            })
            if (warns.length) {
              warns.unshift(h('div', { key: 'warn-title', className: 'ai-idp-field-label' }, '需要注意'))
            }
            return h(
              'div',
              { className: 'ai-idp-body' },
              h('div', { className: 'ai-idp-group' }, '概览'),
              h('div', { className: 'ai-idp-desc', style: { marginBottom: '10px' } }, '这里管理本机身份库本身，不会切换当前对话的身份；人格包在会话窗口顶栏切换。'),
              warns.length ? h('div', { className: 'ai-idp-form', style: { borderColor: 'rgba(238,173,90,.35)', marginBottom: '8px' } }, warns) : null,
              h('div', { className: 'ai-idp-group' }, '快捷动作'),
              h('div', { className: 'ai-idp-item', style: { display: 'flex', alignItems: 'center' } },
                h('div', { className: 'ai-idp-body' }, h('div', { className: 'ai-idp-item-title' }, '新建身份')),
                h('button', { type: 'button', className: 'ai-idp-edit', onClick: function () { patchUi({ tab: 'identity', form: { kind: 'createIdentity' }, notice: '', error: null }) } }, '新建 →')),
              caps.persona ? h('div', { className: 'ai-idp-item', style: { display: 'flex', alignItems: 'center' } },
                h('div', { className: 'ai-idp-body' }, h('div', { className: 'ai-idp-item-title' }, '修改人格'), h('div', { className: 'ai-idp-desc' }, '管理每个身份的人格包')),
                h('button', { type: 'button', className: 'ai-idp-edit', onClick: function () { setTab('persona') } }, '去修改 →')) : null,
              caps.soul ? h('div', { className: 'ai-idp-item', style: { display: 'flex', alignItems: 'center' } },
                h('div', { className: 'ai-idp-body' }, h('div', { className: 'ai-idp-item-title' }, '维护灵魂原则'), h('div', { className: 'ai-idp-desc' }, '遇到两难时它先顾什么')),
                h('button', { type: 'button', className: 'ai-idp-edit', onClick: function () { setTab('soul') } }, '去维护 →')) : null,
              caps.distill ? h('div', { className: 'ai-idp-item', style: { display: 'flex', alignItems: 'center' } },
                h('div', { className: 'ai-idp-body' }, h('div', { className: 'ai-idp-item-title' }, '查看待审候选'), h('div', { className: 'ai-idp-desc' }, pending ? ('当前作用身份有 ' + pending + ' 条待确认') : '暂无待确认候选')),
                h('button', { type: 'button', className: 'ai-idp-edit', onClick: function () { setTab('distill') } }, '去处理 →')) : null,
              h('div', { className: 'ai-idp-group', style: { marginTop: '12px' } }, '身份状态（' + identities.length + '）'),
              identities.map(function (idn) {
                var soulInfo = idn.soul && idn.soul.version ? ('灵魂 v' + idn.soul.version) : '无灵魂'
                var memInfo = idn.provider ? '记忆已连接' : '未接记忆'
                return h('div', { key: 'ov-' + idn.id, className: 'ai-idp-item', style: { display: 'flex', alignItems: 'center' } },
                  h('div', { className: 'ai-idp-avatar' }, firstChar(idn.name || idn.id)),
                  h('div', { className: 'ai-idp-body' },
                    h('div', { className: 'ai-idp-item-title' }, idn.name || idn.id, idn.valid === false ? h('span', { className: 'ai-idp-tag is-warn' }, '记录损坏') : null),
                    h('div', { className: 'ai-idp-desc' }, memInfo + ' · 定义 v' + (idn.definitionVersion || 0) + ' · 人格包 ' + (idn.personaPacks ? idn.personaPacks.length : 1) + ' · ' + soulInfo)
                  ),
                  h('button', { type: 'button', className: 'ai-idp-edit', onClick: function () { chooseIdentity(idn.id); patchUi({ tab: 'identity', notice: '', error: null, form: null }) } }, '打开 →')
                )
              }),
              h('div', { className: 'ai-idp-desc', style: { marginTop: '10px' } }, '需要自定义说话语气、跨对话记忆或行为原则？随时点右上角「＋ 添加能力」按需开启。')
            )
          }

          function renderCapabilitiesTab() {
            return h(
              'div',
              { className: 'ai-idp-body' },
              h('div', { className: 'ai-idp-actions', style: { justifyContent: 'space-between', paddingTop: '0' } },
                h('div', { className: 'ai-idp-item-title' }, '添加能力'),
                h('button', { type: 'button', className: 'ai-idp-edit', onClick: function () { setTab('overview') } }, '← 返回概览')),
              h('div', { className: 'ai-idp-desc', style: { marginBottom: '10px' } }, '按需启用你要用的能力。启用后对应入口会出现在顶部导航栏；停用只隐藏入口，不删任何数据，随时可在本页重新启用。'),
              GLOBAL_CAPABILITY_ITEMS.map(function (item) {
                var on = !!caps[item.id]
                return h('div', { key: 'cap-' + item.id, className: 'ai-idp-item', style: { display: 'flex', alignItems: 'center' } },
                  h('div', { className: 'ai-idp-body' },
                    h('div', { className: 'ai-idp-line' },
                      h('span', { className: 'ai-idp-item-title' }, item.label),
                      h('span', { className: 'ai-idp-tag' }, on ? '已启用' : '未启用')),
                    h('div', { className: 'ai-idp-desc' }, item.desc)),
                  on
                    ? h('div', { className: 'ai-idp-trail' },
                        h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { disableCapability(item.id) } }, '停用'),
                        h('button', { type: 'button', className: 'ai-idp-edit', onClick: function () { setTab(item.id) } }, '去设置'))
                    : h('button', { type: 'button', className: 'ai-idp-btn-primary', onClick: function () { enableCapability(item.id) } }, '启用'))
              })
            )
          }

          function renderSoulTab() {
            if (!activeIdentity) return h('div', { className: 'ai-idp-empty' }, '暂无身份，先在「身份」页新建一个身份。')
            var soul = activeIdentity.soul || { version: 0, entries: [], versions: [], legacyCount: 0 }
            if (soul.problem) {
              return h('div', { className: 'ai-idp-body' },
                h('div', { className: 'ai-idp-group' }, '灵魂'),
                h(AlertBlock, { error: { code: soul.problem.code, message: '灵魂状态无法读取：' + soul.problem.message } }))
            }
            var entries = soul.entries || []
            var versions = (soul.versions || []).slice().reverse()
            var current = soul.version || 0
            var soulPending = (review.candidates || []).filter(function (c) { return c && c.kind === 'soul' })
            var itemNodes = entries.map(function (e) {
              return h('div', { key: e.id, className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-desc', style: { whiteSpace: 'pre-wrap', color: '#dbe7f5', marginBottom: '3px' } }, e.text || '（空）'),
                  h('div', { className: 'ai-idp-desc' }, '来源：' + (e.source || 'user') + (e.addedAt ? ' · ' + formatTime(e.addedAt) : ''))),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'soulEdit', id: e.id, text: e.text || '' }, notice: '', error: null }) } }, '编辑'),
                  h('button', { type: 'button', className: 'ai-idp-btn-danger', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'soulDelete', id: e.id, text: e.text || '' }, notice: '', error: null }) } }, '删除')))
            })
            var emptyNode = entries.length ? null : h('div', { className: 'ai-idp-empty', style: { padding: '18px 8px' } },
              h('div', { style: { marginBottom: '6px' } }, '还没有生效的灵魂条目'),
              h('div', { style: { marginBottom: '10px' } }, '可以直接写第一条，也可以从常用模板填入；暂时不用也不会影响正常对话。'),
              h('div', { className: 'ai-idp-actions', style: { justifyContent: 'center' } },
                h('button', { type: 'button', className: 'ai-idp-btn-primary', onClick: function () { patchUi({ form: { kind: 'soulNew', template: '' }, notice: '', error: null }) } }, '新建第一条灵魂'),
                h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: { kind: 'soulNew', template: 'ask' }, notice: '', error: null }) } }, '从模板开始'),
                h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: { kind: 'soulNew', template: '' }, notice: '', error: null }) } }, '我不知道怎么开始'),
                h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { setTab('overview') } }, '暂时不需要')))
            var versionNodes = versions.map(function (v) {
              var vEntries = v.entries || []
              return h('div', { key: 'sv-' + v.version, className: 'ai-idp-item', style: { alignItems: 'flex-start' } },
                h('div', { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-item-title' }, 'v' + v.version + (v.version === current ? ' · 当前' : '') + '　' + soulActionLabel(v.action)),
                  h('div', { className: 'ai-idp-desc' }, (v.at ? formatTime(v.at) : '') + (v.reason ? ' · ' + v.reason : '')),
                  h('div', { className: 'ai-idp-desc' }, vEntries.length ? vEntries.map(function (e) { return e.text || '' }).join(' / ').slice(0, 240) : '（空）')),
                h('div', { className: 'ai-idp-trail' },
                  v.version !== current ? h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'soulRevert', target: v.version, entries: vEntries }, notice: '', error: null }) } }, '回到此版') : null))
            })
            return h(
              'div',
              { className: 'ai-idp-body' },
              h('div', { className: 'ai-idp-actions', style: { justifyContent: 'space-between', flexWrap: 'wrap' } },
                h('div', { className: 'ai-idp-item-title' }, '灵魂'),
                h('button', { type: 'button', className: 'ai-idp-btn-primary', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'soulNew', template: '' }, notice: '', error: null }) } }, '＋ 新建灵魂')),
              h('div', { className: 'ai-idp-desc', style: { marginBottom: '8px' } }, '灵魂 = 遇到两难时它先顾什么。不是说话风格（去「人格」），也不是绝对不能做（去「身份」）。'),
              h('div', { className: 'ai-idp-desc', style: { marginBottom: '8px' } }, '例：不确定时先说不确定，不猜不编 · 改文件或做不可逆操作前，先问我再动手 · 回答先给结论，再展开解释和依据。'),
              h('div', { className: 'ai-idp-desc', style: { marginBottom: '8px' } }, '这是绝对不能越过的硬规则？去「身份」；这是说话语气和口癖？去「人格」。'),
              h('div', { className: 'ai-idp-desc', style: { marginBottom: '8px' } }, '本次修改保存后会生成新版本，将在下次新对话（或重新唤醒）时生效；已经在进行中的对话不受影响。'),
              soulPending.length ? h('div', { className: 'ai-idp-saved', style: { marginBottom: '8px' } }, '整理页有 ' + soulPending.length + ' 条灵魂候选等待确认。', h('button', { type: 'button', className: 'ai-idp-edit', style: { marginLeft: '8px' }, onClick: function () { setTab('distill') } }, '去接受 →')) : null,
              h('div', { className: 'ai-idp-group' }, '当前生效版本 · v' + current),
              entries.length ? h('div', { style: { marginBottom: '10px' } }, itemNodes,
                h('div', { className: 'ai-idp-actions', style: { justifyContent: 'flex-end' } },
                  h('button', { type: 'button', className: 'ai-idp-btn-danger', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'soulClear' }, notice: '', error: null }) } }, '清空全部…'))) : emptyNode,
              h('div', { className: 'ai-idp-desc', style: { marginBottom: '8px' } }, '新建、编辑、删除和回到旧版都不会抹掉历史：每次保存都是追加一个新的版本。'),
              h('div', { className: 'ai-idp-group' }, '版本历史（' + versions.length + '）'),
              versionNodes.length ? versionNodes : h('div', { className: 'ai-idp-empty' }, '还没有灵魂历史。'))
          }

          function renderIdentityTab() {
            var rows = identities.map(function (idn) {
              var prov = idn.provider
              var provText = prov && prov.name ? (prov.name + ' · ' + providerTypeLabel(prov.type) + ' · ' + providerTrustLabel(prov.trust)) : '未配置 provider'
              return h(
                'div',
                { key: idn.id, className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-avatar' }, firstChar(idn.name || idn.id)),
                h(
                  'div',
                  { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-line' },
                    h('span', { className: 'ai-idp-item-title' }, idn.name || idn.id),
                    idn.valid === false ? h('span', { className: 'ai-idp-tag is-warn' }, '无效') : null),
                  h('div', { className: 'ai-idp-desc' }, 'uid ' + (idn.uid || '—') + ' · 定义 v' + (idn.definitionVersion || 0)),
                  h('div', { className: 'ai-idp-desc' }, provText),
                  h('div', { className: 'ai-idp-desc' }, '人格包 ' + (idn.personaPacks ? idn.personaPacks.length : 0) + ' 个')
                ),
                h(
                  'div',
                  { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'editDefinition', identityId: idn.id } }) } }, '编辑定义'),
                  h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { openHistory(idn.id) } }, '历史'),
                  h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { exportIdentityAction(idn.id) } }, '导出'),
                  h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'deleteIdentity', identityId: idn.id } }) } }, '删除')
                )
              )
            })
            var historyNode = null
            if (ui.history) {
              var hv = ui.history
              var histName = hv.identityId
              var histIdentity = snapIdentity(snap.snapshot, hv.identityId)
              if (histIdentity) histName = histIdentity.name || histIdentity.id
              var currentVersion = histIdentity ? (histIdentity.definitionVersion || 0) : 0
              var histRows = hv.loading
                ? h('div', { className: 'ai-idp-empty' }, '正在读取定义历史…')
                : (hv.error
                    ? h(AlertBlock, { error: hv.error })
                    : (hv.versions.length === 0
                        ? h('div', { className: 'ai-idp-empty' }, '还没有定义历史')
                        : hv.versions.slice().reverse().map(function (v) {
                            return h('div', { key: 'hist-' + v.version, className: 'ai-idp-item' },
                              h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'history', size: 14 })),
                              h('div', { className: 'ai-idp-body' },
                                h('div', { className: 'ai-idp-item-title' }, 'v' + v.version + (v.version === currentVersion ? ' · 当前' : '')),
                                h('div', { className: 'ai-idp-desc' }, (v.at ? formatTime(v.at) + ' · ' : '') + (v.author || '') + (v.reason ? ' · ' + v.reason : '')),
                                h('div', { className: 'ai-idp-desc', style: { whiteSpace: 'pre-wrap' } }, (v.text || '（空定义）').slice(0, 240))),
                              h('div', { className: 'ai-idp-trail' },
                                v.version !== currentVersion
                                  ? h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'revertDefinition', identityId: hv.identityId, expectVersion: currentVersion, targetVersion: v.version } }) } }, '回滚到此版')
                                  : null
                              )
                            )
                          })))
              historyNode = h('div', { className: 'ai-idp-form', style: { marginTop: '8px', paddingTop: '8px' } },
                h('div', { className: 'ai-idp-group' }, '定义历史 · ' + histName),
                histRows,
                h('div', { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ history: null, form: null }) } }, '关闭历史')))
            }
            return h(
              'div',
              null,
              h('div', { className: 'ai-idp-group' }, '身份列表（' + identities.length + '）'),
              identities.length ? rows : h('div', { className: 'ai-idp-empty' }, '暂无身份'),
              historyNode,
              h('div', { className: 'ai-idp-sep' }),
              h(
                'div',
                { className: 'ai-idp-actions', style: { justifyContent: 'flex-start', padding: '0 12px 8px' } },
                h('button', { type: 'button', className: 'ai-idp-btn', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'createIdentity' } }) } }, '新建身份'),
                h('button', { type: 'button', className: 'ai-idp-btn', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'importIdentity' }, error: null }) } }, '导入身份')
              )
            )
          }

          function renderPersonaTab() {
            if (!activeIdentity) return h('div', { className: 'ai-idp-empty' }, '请先选择一个身份。')
            var packs = activeIdentity.personaPacks || []
            var maxChars = activeIdentity.wake ? activeIdentity.wake.maxChars : 2400
            var rows = packs.map(function (p) {
              var isDefault = !!p.isDefault
              return h(
                'div',
                { key: p.slug, className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'persona', size: 14 })),
                h(
                  'div',
                  { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-line' },
                    h('span', { className: 'ai-idp-item-title' }, p.name || p.slug),
                    isDefault ? h('span', { className: 'ai-idp-tag' }, '默认') : null),
                  h('div', { className: 'ai-idp-desc ai-idp-pack-desc' }, p.description || '（无描述）'),
                  h('div', { className: 'ai-idp-desc' }, p.chars + ' 字 / 上限 ' + maxChars)
                ),
                h(
                  'div',
                  { className: 'ai-idp-trail' },
                  isDefault
                    ? h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { copyDefaultPack(activeId) } }, '复制为自定义人格包')
                    : h('span', null,
                        h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { editPack(activeId, p.slug) } }, '编辑'),
                        h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'deletePack', identityId: activeId, slug: p.slug } }) } }, '删除'))
                )
              )
            })
            return h(
              'div',
              null,
              h('div', { className: 'ai-idp-group' }, '人格包（' + activeIdentity.name + ' · ' + packs.length + '）'),
              packs.length ? rows : h('div', { className: 'ai-idp-empty' }, '该身份暂无可用人格包'),
              h('div', { className: 'ai-idp-sep' }),
              h(
                'div',
                { className: 'ai-idp-actions', style: { justifyContent: 'flex-start', padding: '0 12px 8px' } },
                h('button', { type: 'button', className: 'ai-idp-btn', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'createPack', identityId: activeId } }) } }, '新建人格包')
              )
            )
          }

          function renderMemoryTab() {
            if (!activeIdentity) return h('div', { className: 'ai-idp-empty' }, '请先选择一个身份。')
            var prov = activeIdentity.provider
            var providers = Array.isArray(activeIdentity.providers) ? activeIdentity.providers.filter(function (p) { return p && p.name }) : (prov && prov.name ? [prov] : [])
            var anchorMemory = activeIdentity.anchorMemory || 'chain'
            var wake = activeIdentity.wake || { include: [], maxChars: 2400 }
            var wakeSpec = snapWakeSpec(snap.snapshot)
            var includeLabels = (wake.include || []).map(function (inc) { return wakeSpec.labels[inc] || inc }).join('、') || '（空）'
            var providerRows = providers.map(function (p) {
              return h(
                'div',
                { key: p.name, className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'workspace', size: 14 })),
                h('div', { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-item-title' }, p.name + (p.isDefault ? '（默认）' : '')),
                  h('div', { className: 'ai-idp-desc' }, providerTypeLabel(p.type) + ' · ' + providerTrustLabel(p.trust))),
                h('div', { className: 'ai-idp-trail' },
                  p.isDefault ? null : h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { setDefaultProviderAction(activeId, p.name) } }, '设为默认'),
                  p.trust === 'trusted'
                    ? h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { setProviderTrustAction(activeId, p.name, false) } }, '撤销信任')
                    : h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { setProviderTrustAction(activeId, p.name, true) } }, '信任'))
              )
            })
            return h(
              'div',
              null,
              h('div', { className: 'ai-idp-group' }, '记忆 provider'),
              providerRows.length ? providerRows : h('div', { className: 'ai-idp-empty' }, '未配置 provider；请在身份目录配置 providers.json。'),
              h('div', { className: 'ai-idp-group' }, '锚点记忆'),
              h('div', { className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'lock', size: 14 })),
                h('div', { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-item-title' }, '按接续关系过滤记忆'),
                  h('div', { className: 'ai-idp-desc' }, anchorMemory === 'chain' ? '已开启：只召回本会话与接续链的记忆' : '已关闭：不按锚点链过滤记忆')),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { setAnchorMemoryAction(activeId, anchorMemory === 'chain' ? 'off' : 'chain') } }, anchorMemory === 'chain' ? '关闭' : '开启'))),
              h('div', { className: 'ai-idp-group' }, 'Wake 注入'),
              h('div', { className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'lock', size: 14 })),
                h('div', { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-item-title' }, '注入字段'),
                  h('div', { className: 'ai-idp-desc' }, includeLabels),
                  h('div', { className: 'ai-idp-desc' }, 'maxChars ' + wake.maxChars + ' · onError ' + wake.onError)),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'wake', identityId: activeId } }) } }, '编辑'))),
              h('div', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }), 'provider 密钥与 MCP 命令参数不在本页暴露。')
            )
          }

          function distillDraft() {
            if (ui.form && ui.form.kind === 'distill' && ui.form.draft) return ui.form.draft
            return snapDistillCfg(snap.snapshot)
          }

          function renderDistillTab() {
            var cfg = distillDraft()
            var specs = snapDistillSpecs(snap.snapshot)
            var audit = snapAudit(snap.snapshot)
            var fields = []
            for (var i = 0; i < specs.length; i++) {
              var sp = specs[i]
              var val = cfg[sp.key]
              var control = null
              if (sp.kind === 'enum') {
                var enumOpts = (sp.enum || []).map(function (ev) {
                  return h('option', { key: String(ev), value: String(ev) }, String(ev))
                })
                control = h(
                  'select',
                  {
                    className: 'ai-idp-input',
                    value: val === undefined || val === null ? '' : String(val),
                    onChange: function (key) { return function (ev) { patchDistillField(key, ev.target.value) } }(sp.key),
                  },
                  enumOpts
                )
              } else if (sp.kind === 'kinds') {
                var kindBoxes = (sp.enum || []).map(function (k) {
                  var on = Array.isArray(val) && val.indexOf(k) !== -1
                  return h(
                    'label',
                    { key: String(k), className: 'ai-idp-anchor-check', style: { marginRight: '12px' } },
                    h('input', { type: 'checkbox', checked: on, onChange: function () { patchDistillKind(String(k), !on) } }),
                    String(k)
                  )
                })
                control = h('div', { style: { display: 'flex', flexWrap: 'wrap', paddingTop: '8px' } }, kindBoxes)
              } else if (sp.kind === 'int') {
                control = h(
                  'input',
                  {
                    type: 'number',
                    className: 'ai-idp-input',
                    min: sp.min,
                    max: sp.max,
                    value: val === undefined || val === null ? '' : String(val),
                    onChange: function (key) { return function (ev) { patchDistillField(key, ev.target.value) } }(sp.key),
                  }
                )
              } else {
                control = h(
                  'input',
                  {
                    type: 'text',
                    className: 'ai-idp-input',
                    placeholder: '（未配置）',
                    value: val === undefined || val === null ? '' : String(val),
                    onChange: function (key) { return function (ev) { patchDistillField(key, ev.target.value) } }(sp.key),
                  }
                )
              }
              fields.push(h(
                'div',
                { key: sp.key, className: 'ai-idp-field' },
                h('label', { className: 'ai-idp-field-label' }, sp.label, h('span', {}, (sp.advanced ? '高级 · ' : '') + (sp.help || ''))),
                control
              ))
            }
            var auditRows = audit.length
              ? audit.slice(0, 10).map(function (a, idx) {
                  var at = a.at ? formatTime(a.at) : ''
                  return h('div', { key: idx, className: 'ai-idp-item' },
                    h('div', { className: 'ai-idp-body' },
                      h('div', { className: 'ai-idp-item-title' }, (a.outcome || '?') + ' · ' + at),
                      h('div', { className: 'ai-idp-desc' }, a.reason || '')))
                })
              : [h('div', { key: 'empty', className: 'ai-idp-empty' }, '暂无整理记录')]
            var reviewRows = []
            if (review.loading) {
              reviewRows = [h('div', { key: 'loading', className: 'ai-idp-empty' }, '正在读取待审列表…')]
            } else if (review.error) {
              reviewRows = [h('div', { key: 'error', className: 'ai-idp-error' }, String(review.error.message || '待审列表读取失败'))]
            } else {
              for (var ci = 0; ci < review.candidates.length; ci++) {
                reviewRows.push((function (c) {
                  return h('div', { key: 'c-' + c.id, className: 'ai-idp-item' },
                    h('div', { className: 'ai-idp-body' },
                      h('div', { className: 'ai-idp-item-title' }, '记忆候选 · ' + c.kind),
                      h('div', { className: 'ai-idp-desc' }, c.text)),
                    h('div', { className: 'ai-idp-actions' },
                      h('button', { type: 'button', className: 'ai-idp-btn-primary', disabled: ui.busy !== null, onClick: function () { decideGlobalCandidate(c.id, 'accept') } }, '接受'),
                      h('button', { type: 'button', className: 'ai-idp-btn', disabled: ui.busy !== null, onClick: function () { decideGlobalCandidate(c.id, 'reject') } }, '拒绝')))
                })(review.candidates[ci]))
              }
              for (var pi = 0; pi < review.proposals.length; pi++) {
                reviewRows.push((function (p) {
                  return h('div', { key: 'p-' + p.id, className: 'ai-idp-item' },
                    h('div', { className: 'ai-idp-body' },
                      h('div', { className: 'ai-idp-item-title' }, '身份定义提议 · 基线 v' + p.baseVersion),
                      h('div', { className: 'ai-idp-desc' }, p.text)),
                    h('div', { className: 'ai-idp-actions' },
                      h('button', { type: 'button', className: 'ai-idp-btn-primary', disabled: ui.busy !== null, onClick: function () { decideGlobalProposal(p.id, 'accept') } }, '接受'),
                      h('button', { type: 'button', className: 'ai-idp-btn', disabled: ui.busy !== null, onClick: function () { decideGlobalProposal(p.id, 'reject') } }, '拒绝')))
                })(review.proposals[pi]))
              }
              if (reviewRows.length === 0) {
                reviewRows = [h('div', { key: 'empty', className: 'ai-idp-empty' }, '暂无待审记忆候选或身份定义提议')]
              }
            }
            var runPickerEl = null
            if (!runPicker.open) {
              runPickerEl = h('div', { className: 'ai-idp-actions' },
                h('button', { type: 'button', className: 'ai-idp-btn-primary', disabled: ui.busy !== null, onClick: openRunPicker }, '选择会话开始整理'))
            } else if (runPicker.loading) {
              runPickerEl = h('div', { className: 'ai-idp-empty' }, '正在读取会话…')
            } else if (runPicker.error) {
              runPickerEl = h('div', { className: 'ai-idp-error' }, String((runPicker.error && runPicker.error.message) || '会话列表读取失败'))
            } else if (runPicker.sessions.length === 0) {
              runPickerEl = h('div', { className: 'ai-idp-empty' }, '没有运行中的可整理会话；请先在侧栏打开一条对话。')
            } else {
              var sessionOpts = runPicker.sessions.map(function (s) {
                return h('option', { key: s.sessionId, value: s.sessionId }, (s.title || s.sessionId) + (s.archived ? '（已归档）' : ''))
              })
              runPickerEl = h('div', null,
                h('div', { className: 'ai-idp-field' },
                  h('label', { className: 'ai-idp-field-label' }, '选择会话', h('span', {}, '只整理选中的这一条对话')),
                  h('select', { className: 'ai-idp-input', value: runPicker.selected, onChange: function (ev) { setRunPicker(Object.assign({}, runPicker, { selected: ev.target.value })) } }, sessionOpts)),
                h('div', { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn-primary', disabled: runPicker.loading || !runPicker.selected || ui.busy !== null, onClick: runDistillForPickedSession }, '现在整理'))
              )
            }
            return h(
              'div',
              null,
              h('div', { className: 'ai-idp-group' }, '自动整理设置（全部字段）'),
              h('div', { className: 'ai-idp-form' }, fields),
              h(
                'div',
                { className: 'ai-idp-actions' },
                h('button', { type: 'button', className: 'ai-idp-btn-primary', disabled: ui.busy !== null, onClick: function () { saveDistill() } }, '保存整理设置')
              ),
              h('div', { className: 'ai-idp-sep' }),
              h('div', { className: 'ai-idp-group' }, '手动整理'),
              runPickerEl,
              h('div', { className: 'ai-idp-group' }, '待审列表'),
              reviewRows,
              h('div', { className: 'ai-idp-group' }, '最近整理记录'),
              auditRows,
              h('div', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }), '手动整理需要选择一个会话；只生成待审候选，不会自动接受。')
            )
          }

          function patchDistillField(key, raw) {
            var draft = Object.assign({}, distillDraft())
            var sp = null
            var specs = snapDistillSpecs(snap.snapshot)
            for (var i = 0; i < specs.length; i++) if (specs[i].key === key) sp = specs[i]
            if (sp && sp.kind === 'int') {
              var n = raw === '' ? '' : Number(raw)
              draft[key] = (raw === '' || !isFinite(n)) ? undefined : n
            } else {
              draft[key] = raw
            }
            patchUi({ form: { kind: 'distill', draft: draft } })
          }

          function patchDistillKind(kind, on) {
            var draft = Object.assign({}, distillDraft())
            var kinds = Array.isArray(draft.kinds) ? draft.kinds.slice() : []
            var idx = kinds.indexOf(kind)
            if (on && idx === -1) kinds.push(kind)
            if (!on && idx !== -1) kinds.splice(idx, 1)
            draft.kinds = kinds
            patchUi({ form: { kind: 'distill', draft: draft } })
          }

          function saveDistill() {
            var draft = distillDraft()
            // provider/model must be paired; drop unpaired empties before send.
            var clean = Object.assign({}, draft)
            if (Array.isArray(clean.kinds) && !clean.kinds.length) clean.kinds = ['memory']
            if ((clean.provider === '' || clean.provider === undefined) !== (clean.model === '' || clean.model === undefined)) {
              if (!clean.provider) delete clean.provider
              if (!clean.model) delete clean.model
            }
            Object.keys(clean).forEach(function (k) {
              if (clean[k] === undefined || clean[k] === '') {
                if (k === 'provider' || k === 'model') delete clean[k]
                else if (k === 'mode' || k === 'kinds') { /* keep required */ }
              }
            })
            return saveGlobal({ distill: clean }, '整理设置已保存')
          }

          function renderSessionTab() {
            var selector = snapSelector(snap.snapshot)
            var ibyws = snapIbyWs(snap.snapshot)
            var entries = Object.keys(ibyws).map(function (dir) {
              return h('div', { key: dir, className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'workspace', size: 14 })),
                h('div', { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-item-title' }, ibyws[dir]),
                  h('div', { className: 'ai-idp-desc' }, dir)))
            })
            return h(
              'div',
              null,
              h('div', { className: 'ai-idp-group' }, '新会话选择器'),
              h('div', { className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'plus', size: 14 })),
                h('div', { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-item-title' }, '新会话身份选择器'),
                  h('div', { className: 'ai-idp-desc' }, selector ? '已启用' : '已关闭')),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { saveGlobal({ newSessionSelector: !selector }, selector ? '已关闭选择器' : '已启用选择器') } }, selector ? '关闭' : '启用'))),
              h('div', { className: 'ai-idp-group' }, '工作区 → 身份映射'),
              entries.length ? entries : h('div', { className: 'ai-idp-empty' }, '暂无工作区映射'),
              h('div', { className: 'ai-idp-actions', style: { justifyContent: 'flex-start', padding: '0 12px 8px' } },
                h('button', { type: 'button', className: 'ai-idp-btn', disabled: ui.busy !== null || !activeIdentity, onClick: function () { patchUi({ form: { kind: 'addMapping' } }) } }, '添加或修改映射')),
              h('div', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }), '工作区路径必须是绝对路径；保存后覆盖同名映射，不会删除已有映射。')
            )
          }

          function renderConnectionTab() {
            var bili = snapBili(snap.snapshot)
            var patterns = bili.protectedPatterns || []
            var actual = bili.actual || null
            var actualPatterns = actual && Array.isArray(actual.protectedPatterns) ? actual.protectedPatterns : []
            return h(
              'div',
              null,
              h('div', { className: 'ai-idp-group' }, 'bili 适配器'),
              h('div', { className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'gear', size: 14 })),
                h('div', { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-item-title' }, '适配器开关'),
                  h('div', { className: 'ai-idp-desc' }, bili.envOff ? '已被环境变量 WAKEFILE_BILI_ADAPTER=off 强制关闭' : (bili.adapterEnabled ? '已启用' : '已关闭'))),
                bili.envOff
                  ? null
                  : h('div', { className: 'ai-idp-trail' },
                      h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { saveGlobal({ biliAdapterEnabled: !bili.adapterEnabled }, bili.adapterEnabled ? '已关闭适配器' : '已启用适配器') } }, bili.adapterEnabled ? '关闭' : '启用'))),
              h('div', { className: 'ai-idp-group' }, '本机 bili 状态'),
              actual
                ? h('div', { className: 'ai-idp-item' },
                    h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'info', size: 14 })),
                    h('div', { className: 'ai-idp-body' },
                      h('div', { className: 'ai-idp-item-title' }, actual.configExists ? (actual.valid ? '已检测到 bili 配置' : 'bili 配置存在但格式有误') : '未检测到 bili 配置'),
                      h('div', { className: 'ai-idp-desc', style: { whiteSpace: 'normal', overflow: 'visible' } }, actual.configPath || ''),
                      h('div', { className: 'ai-idp-desc' }, '端口 ' + actual.port + (actual.portFromFile ? '（端口文件）' : '（默认）') + ' · wakefile 标记 ' + (actual.hasWakefilePattern ? '已有' : '缺少') + ' · 旧标记 ' + (actual.hasLegacyPattern ? '已有' : '缺少')),
                      actual.error ? h('div', { className: 'ai-idp-desc is-warn' }, actual.error) : null),
                    h('div', { className: 'ai-idp-trail' },
                      h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { refreshGlobalSnapshot(rpc) } }, '重新检测')))
                : h('div', { className: 'ai-idp-empty' }, '旧版 Host 不返回 bili 实况'),
              h('div', { className: 'ai-idp-group' }, '实际保护标记'),
              (actual ? actualPatterns : patterns).length
                ? (actual ? actualPatterns : patterns).map(function (p) { return h('div', { key: p, className: 'ai-idp-item' }, h('div', { className: 'ai-idp-body' }, h('div', { className: 'ai-idp-item-title' }, p))) })
                : h('div', { className: 'ai-idp-empty' }, 'bili 配置中没有保护标记'),
              h('div', { className: 'ai-idp-group' }, '适配器默认写入的值'),
              patterns.length
                ? patterns.map(function (p) { return h('div', { key: p, className: 'ai-idp-item' }, h('div', { className: 'ai-idp-body' }, h('div', { className: 'ai-idp-item-title' }, p))) })
                : h('div', { className: 'ai-idp-empty' }, '无默认保护标记')
            )
          }

          function renderSystemTab() {
            var paths = snapPaths(snap.snapshot)
            var backups = snapBackups(snap.snapshot)
            var rows = backups.map(function (b) {
              return h('div', { key: b.backupId, className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'history', size: 14 })),
                h('div', { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-item-title' }, b.slug),
                  h('div', { className: 'ai-idp-desc' }, 'uid ' + b.uid + ' · ' + (b.deletedAt ? formatTime(b.deletedAt) : '') + (b.forced ? ' · 强制' : '')),
                  h('div', { className: 'ai-idp-desc' }, b.backupId)),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'restoreBackup', backupId: b.backupId, slug: b.slug } }) } }, '恢复'),
                  h('button', { type: 'button', className: 'ai-idp-edit', disabled: ui.busy !== null, onClick: function () { patchUi({ form: { kind: 'deleteBackup', backupId: b.backupId, slug: b.slug } }) } }, '清除')))
            })
            return h(
              'div',
              null,
              h('div', { className: 'ai-idp-group' }, '版本与路径'),
              h('div', { className: 'ai-idp-item' },
                h('div', { className: 'ai-idp-avatar' }, h(Icon, { name: 'info', size: 14 })),
                h('div', { className: 'ai-idp-body' },
                  h('div', { className: 'ai-idp-item-title' }, 'wakefile-core v' + (snap.snapshot && snap.snapshot.version ? snap.snapshot.version : '?')),
                  h('div', { className: 'ai-idp-desc', style: { whiteSpace: 'normal', overflow: 'visible' } }, 'home: ' + paths.home),
                  h('div', { className: 'ai-idp-desc', style: { whiteSpace: 'normal', overflow: 'visible' } }, 'identities: ' + paths.identitiesDir),
                  h('div', { className: 'ai-idp-desc', style: { whiteSpace: 'normal', overflow: 'visible' } }, 'state: ' + paths.stateDir))),
              h('div', { className: 'ai-idp-group' }, '回收站（' + backups.length + '）'),
              backups.length ? rows : h('div', { className: 'ai-idp-empty' }, '回收站为空'),
              h('div', { className: 'ai-idp-group' }, '导入 / 导出'),
              h('div', { className: 'ai-idp-actions', style: { justifyContent: 'flex-start', padding: '0 12px 8px' } },
                h('button', { type: 'button', className: 'ai-idp-btn', disabled: ui.busy !== null || !activeId, onClick: function () { exportIdentityAction(activeId) } }, '导出当前身份'),
                h('button', { type: 'button', className: 'ai-idp-btn', disabled: ui.busy !== null || !activeId, onClick: function () { patchUi({ form: { kind: 'importIdentity' }, error: null }) } }, '导入身份包')),
              h('div', { className: 'ai-idp-footer' }, h(Icon, { name: 'info', size: 12 }), '导出写到 state/exports；导入须填本机绝对路径。回收站恢复/清除与定义历史会先在界面确认。')
            )
          }

          function renderForm() {
            var form = ui.form
            if (!form) return null
            if (form.kind === 'editDefinition') {
              var idn = snapIdentity(snap.snapshot, form.identityId)
              if (!idn) return null
              return h(
                'div',
                { className: 'ai-idp-form', style: { borderTop: '1px solid rgba(157,181,205,.12)', marginTop: '8px', paddingTop: '10px' } },
                h('label', { className: 'ai-idp-field-label' }, '编辑定义 · ' + (idn.name || idn.id) + '（当前 v' + (idn.definitionVersion || 0) + '）'),
                h('textarea', {
                  className: 'ai-idp-textarea',
                  defaultValue: idn.definition || '',
                  placeholder: '在此输入该身份的定义…',
                }),
                h(
                  'div',
                  { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button',
                    className: 'ai-idp-btn-primary',
                    disabled: ui.busy !== null,
                    onClick: function (ev) {
                      var ta = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form').querySelector('textarea') : null
                      if (!ta) return
                      saveDefinition(form.identityId, idn.definitionVersion || 0, ta.value)
                    },
                  }, '保存定义')
                )
              )
            }
            if (form.kind === 'createIdentity') {
              return h(
                'div',
                { className: 'ai-idp-form', style: { borderTop: '1px solid rgba(157,181,205,.12)', marginTop: '8px', paddingTop: '10px' } },
                h('label', { className: 'ai-idp-field-label' }, '新建身份'),
                h('input', { className: 'ai-idp-input', placeholder: '名称（如「远」）' }),
                h('input', { className: 'ai-idp-input', placeholder: '身份 ID（英文 slug，可选；纯中文名称必须填写）', style: { marginTop: '8px' } }),
                h('textarea', { className: 'ai-idp-textarea', placeholder: '可选：初始定义', style: { marginTop: '8px' } }),
                h(
                  'div',
                  { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button',
                    className: 'ai-idp-btn-primary',
                    disabled: ui.busy !== null,
                    onClick: function (ev) {
                      var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                      if (!box) return
                      var inputs = box.querySelectorAll('input')
                      var name = inputs && inputs[0] ? inputs[0].value : ''
                      var slug = inputs && inputs[1] ? inputs[1].value.trim() : ''
                      var tas = box.querySelectorAll('textarea')
                      var def = tas && tas[0] ? tas[0].value : ''
                      if (!name || !name.trim()) { patchUi({ error: { code: 'INVALID_ARGS', message: '名称不能为空' } }); return }
                      createIdentity(name.trim(), def, slug)
                    },
                  }, '创建')
                )
              )
            }
            if (form.kind === 'deleteIdentity') {
              var didn = snapIdentity(snap.snapshot, form.identityId)
              return h(
                'div',
                { className: 'ai-idp-confirm' },
                h('div', { className: 'ai-idp-confirm-text' }, '确认删除身份「' + (didn ? (didn.name || didn.id) : form.identityId) + '」？删除前会备份到回收站。'),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', { type: 'button', className: 'ai-idp-btn-danger', disabled: ui.busy !== null, onClick: function () { deleteIdentity(form.identityId) } }, '确认删除'))
              )
            }
            if (form.kind === 'createPack') {
              return h(
                'div',
                { className: 'ai-idp-form', style: { borderTop: '1px solid rgba(157,181,205,.12)', marginTop: '8px', paddingTop: '10px' } },
                h('label', { className: 'ai-idp-field-label' }, '新建人格包'),
                h('input', { className: 'ai-idp-input', placeholder: '名称' }),
                h('input', { className: 'ai-idp-input', placeholder: '描述（可选）', style: { marginTop: '8px' } }),
                h('textarea', { className: 'ai-idp-textarea', placeholder: '人格文本', style: { marginTop: '8px' } }),
                h(
                  'div',
                  { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button',
                    className: 'ai-idp-btn-primary',
                    disabled: ui.busy !== null,
                    onClick: function (ev) {
                      var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                      if (!box) return
                      var inputs = box.querySelectorAll('input')
                      var name = inputs && inputs[0] ? inputs[0].value : ''
                      var desc = inputs && inputs[1] ? inputs[1].value : ''
                      var tas = box.querySelectorAll('textarea')
                      var text = tas && tas[0] ? tas[0].value : ''
                      if (!name || !name.trim()) { patchUi({ error: { code: 'INVALID_ARGS', message: '名称不能为空' } }); return }
                      createPack(form.identityId, name.trim(), desc, text)
                    },
                  }, '创建')
                )
              )
            }
            if (form.kind === 'wake') {
              var wid = snapIdentity(snap.snapshot, form.identityId)
              if (!wid) return null
              var wcfg = wid.wake || { include: [], maxChars: 2400, onError: 'degrade' }
              var wspec = snapWakeSpec(snap.snapshot) || { includes: [], labels: {} }
              var chosen = wcfg.include || []
              var labelsMap = wspec.labels || {}
              return h(
                'div',
                { className: 'ai-idp-form', style: { borderTop: '1px solid rgba(157,181,205,.12)', marginTop: '8px', paddingTop: '10px' } },
                h('label', { className: 'ai-idp-field-label' }, '编辑 Wake 注入 · ' + (wid.name || wid.id)),
                h('div', { className: 'ai-idp-actions', style: { justifyContent: 'flex-start', flexWrap: 'wrap', paddingTop: '4px' } },
                  (wspec.includes || []).map(function (inc) {
                    var id = 'wake-inc-' + form.identityId + '-' + inc
                    return h('label', { key: inc, htmlFor: id, className: 'ai-idp-field-label', style: { display: 'inline-flex', alignItems: 'center', gap: '6px', marginRight: '14px' } },
                      h('input', { id: id, type: 'checkbox', defaultChecked: chosen.indexOf(inc) >= 0, 'data-wake-include': inc }),
                      labelsMap[inc] || inc)
                  })),
                h('div', { className: 'ai-idp-actions', style: { justifyContent: 'flex-start', gap: '10px', marginTop: '8px' } },
                  h('label', { className: 'ai-idp-field-label', style: { margin: 0 } }, 'maxChars'),
                  h('input', { className: 'ai-idp-input', type: 'number', min: 1, defaultValue: String(wcfg.maxChars || 2400), 'data-wake-maxchars': '1', style: { width: '120px' } }),
                  h('label', { className: 'ai-idp-field-label', style: { margin: 0 } }, 'onError'),
                  h('select', { className: 'ai-idp-input', defaultValue: wcfg.onError || 'degrade', 'data-wake-onerror': '1', style: { width: '150px' } },
                    h('option', { value: 'degrade' }, 'degrade'),
                    h('option', { value: 'error' }, 'error'))),
                h('div', { className: 'ai-idp-desc', style: { marginTop: '6px' } }, '保存后更新该身份的 wake.json；空 include 允许，但会导致基本段落都不注入。'),
                h('div', { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button',
                    className: 'ai-idp-btn-primary',
                    disabled: ui.busy !== null,
                    onClick: function (ev) {
                      var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                      if (!box) return
                      var inc = []
                      var checks = box.querySelectorAll('input[data-wake-include]')
                      for (var i = 0; i < checks.length; i++) if (checks[i].checked) inc.push(checks[i].getAttribute('data-wake-include'))
                      var mc = box.querySelector('input[data-wake-maxchars]')
                      var oe = box.querySelector('select[data-wake-onerror]')
                      var maxChars = mc ? Number(mc.value) : NaN
                      if (!Number.isInteger(maxChars) || maxChars <= 0) { patchUi({ error: { code: 'INVALID_ARGS', message: 'maxChars 必须是正整数' } }); return }
                      setWakeSettingsAction(form.identityId, inc, maxChars, oe ? oe.value : 'degrade')
                    },
                  }, '保存 Wake 设置'))
              )
            }
            if (form.kind === 'deletePack') {
              return h(
                'div',
                { className: 'ai-idp-confirm' },
                h('div', { className: 'ai-idp-confirm-text' }, '确认删除人格包「' + form.slug + '」？默认人格包不可删除。'),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', { type: 'button', className: 'ai-idp-btn-danger', disabled: ui.busy !== null, onClick: function () { deletePack(form.identityId, form.slug) } }, '确认删除'))
              )
            }
            if (form.kind === 'editPack') {
              var pd = form.detail
              if (!pd) return null
              var pblocks = Array.isArray(pd.blocks) ? pd.blocks : []
              return h(
                'div',
                { className: 'ai-idp-form', style: { borderTop: '1px solid rgba(157,181,205,.12)', marginTop: '8px', paddingTop: '10px' } },
                h('label', { className: 'ai-idp-field-label' }, '编辑人格包 · ' + (pd.name || form.slug)),
                h('input', { className: 'ai-idp-input', defaultValue: pd.name || '', 'data-pack-name': '1' }),
                h('input', { className: 'ai-idp-input', defaultValue: pd.description || '', placeholder: '描述（可选）', 'data-pack-desc': '1', style: { marginTop: '8px' } }),
                pblocks.map(function (b, idx) {
                  return h('div', { key: b.file || String(idx), style: { marginTop: '8px' } },
                    h('div', { className: 'ai-idp-desc' }, b.file || 'text'),
                    h('textarea', { className: 'ai-idp-textarea', defaultValue: b.text || '', 'data-pack-block': String(idx) }))
                }),
                h('div', { className: 'ai-idp-desc', style: { marginTop: '6px' } }, '总字数 ' + (pd.chars || 0) + ' / 上限 ' + (pd.maxChars || 2400)),
                h(
                  'div',
                  { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button',
                    className: 'ai-idp-btn-primary',
                    disabled: ui.busy !== null || !!pd.isDefault || !!pd.readOnly,
                    onClick: function (ev) {
                      var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                      if (!box) return
                      var nameInput = box.querySelector('input[data-pack-name]')
                      var descInput = box.querySelector('input[data-pack-desc]')
                      var textareas = box.querySelectorAll('textarea[data-pack-block]')
                      var blocks = []
                      for (var bi = 0; bi < pblocks.length; bi++) {
                        var ta = box.querySelector('textarea[data-pack-block="' + bi + '"]')
                        blocks.push({ file: pblocks[bi].file, text: ta ? ta.value : (pblocks[bi].text || '') })
                      }
                      if (pblocks.length === 0) blocks = [{ file: '00.md', text: textareas && textareas[0] ? textareas[0].value : '' }]
                      var nm = nameInput ? nameInput.value.trim() : ''
                      if (!nm) { patchUi({ error: { code: 'INVALID_ARGS', message: '名称不能为空' } }); return }
                      savePackEdit(form, nm, descInput ? descInput.value : '', blocks)
                    },
                  }, '保存人格包')
                )
              )
            }
            if (form.kind === 'addMapping') {
              return h(
                'div',
                { className: 'ai-idp-form', style: { borderTop: '1px solid rgba(157,181,205,.12)', marginTop: '8px', paddingTop: '10px' } },
                h('label', { className: 'ai-idp-field-label' }, '添加或修改工作区映射'),
                h('input', { className: 'ai-idp-input', placeholder: '工作区绝对路径，如 C:\\work\\alpha', 'data-mapping-path': '1' }),
                h('select', { className: 'ai-idp-input', defaultValue: activeId, 'data-mapping-identity': '1', style: { marginTop: '8px' } },
                  identities.map(function (idn) { return h('option', { key: idn.id, value: idn.id }, (idn.name || idn.id) + '（' + idn.id + '）') })),
                h('div', { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button', className: 'ai-idp-btn-primary', disabled: ui.busy !== null,
                    onClick: function (ev) {
                      var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                      if (!box) return
                      var dirInput = box.querySelector('input[data-mapping-path]')
                      var sel = box.querySelector('select[data-mapping-identity]')
                      var dir = dirInput ? dirInput.value.trim() : ''
                      var id = sel ? sel.value : ''
                      if (!dir || !id) { patchUi({ error: { code: 'INVALID_ARGS', message: '路径和身份都不能为空' } }); return }
                      var nextMap = Object.assign({}, snapIbyWs(snap.snapshot) || {})
                      nextMap[dir] = id
                      saveGlobal({ identityByWorkspace: nextMap }, '映射已保存')
                    },
                  }, '保存映射')
                )
              )
            }
            if (form.kind === 'revertDefinition') {
              var revertIdn = snapIdentity(snap.snapshot, form.identityId)
              var revertName = revertIdn ? (revertIdn.name || revertIdn.id) : form.identityId
              return h('div', { className: 'ai-idp-confirm' },
                h('div', { className: 'ai-idp-confirm-text' }, '确认把「' + revertName + '」的定义回滚到 v' + form.targetVersion + '？当前 v' + form.expectVersion + ' 会保留，回滚会生成一个新版本。'),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', { type: 'button', className: 'ai-idp-btn-primary', disabled: ui.busy !== null, onClick: function () { revertDefinitionAction(form.identityId, form.expectVersion, form.targetVersion) } }, '确认回滚')))
            }
            if (form.kind === 'restoreBackup') {
              return h('div', { className: 'ai-idp-confirm' },
                h('div', { className: 'ai-idp-confirm-text' }, '确认恢复回收站备份「' + form.slug + '」？如果同名身份已存在，会拒绝覆盖。'),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', { type: 'button', className: 'ai-idp-btn-primary', disabled: ui.busy !== null, onClick: function () { restoreBackupAction(form.backupId) } }, '确认恢复')))
            }
            if (form.kind === 'deleteBackup') {
              return h('div', { className: 'ai-idp-confirm' },
                h('div', { className: 'ai-idp-confirm-text' }, '确认永久清除回收站备份「' + form.slug + '」？清除后不能从本机回收站恢复；身份已解绑的会话记录也会失去恢复源。'),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', { type: 'button', className: 'ai-idp-btn-danger', disabled: ui.busy !== null, onClick: function () { deleteBackupAction(form.backupId) } }, '确认清除')))
            }
            if (form.kind === 'importIdentity') {
              return h('div', { className: 'ai-idp-form', style: { borderTop: '1px solid rgba(157,181,205,.12)', marginTop: '8px', paddingTop: '10px' } },
                h('label', { className: 'ai-idp-field-label' }, '导入身份包'),
                h('input', { className: 'ai-idp-input', placeholder: '身份包绝对路径，例如 C:\\work\\alpha\\state\\tmp\\alpha-identity', 'data-import-path': '1' }),
                h('input', { className: 'ai-idp-input', placeholder: '可选：新 slug（留空沿用包内 slug）', 'data-import-as': '1', style: { marginTop: '8px' } }),
                h('div', { className: 'ai-idp-desc', style: { marginTop: '6px' } }, '会校验 manifest 和文件哈希；默认拒绝覆盖现有身份或复用已有 uid。'),
                h('div', { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button', className: 'ai-idp-btn-primary', disabled: ui.busy !== null,
                    onClick: function (ev) {
                      var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                      if (!box) return
                      var pathInput = box.querySelector('input[data-import-path]')
                      var asInput = box.querySelector('input[data-import-as]')
                      var pkg = pathInput ? pathInput.value.trim() : ''
                      var asName = asInput ? asInput.value.trim() : ''
                      if (!pkg) { patchUi({ error: { code: 'INVALID_ARGS', message: '身份包路径不能为空' } }); return }
                      importIdentityAction(pkg, asName)
                    },
                  }, '开始导入')))
            }
            if (form.kind === 'soulNew') {
              if (!activeIdentity) return null
              var soulIdn = activeIdentity
              var soulDefault = ''
              if (form.template) {
                for (var ti = 0; ti < SOUL_TEMPLATES.length; ti++) {
                  var st = SOUL_TEMPLATES[ti]
                  if (st.key === form.template || (form.template === 'ask' && st.key === 'ask-first')) { soulDefault = st.text; break }
                }
              }
              return h(
                'div',
                { className: 'ai-idp-form', style: { borderTop: '1px solid rgba(157,181,205,.12)', marginTop: '8px', paddingTop: '10px' } },
                h('label', { className: 'ai-idp-field-label' }, '新建灵魂 · ' + (soulIdn.name || soulIdn.id)),
                h('div', { className: 'ai-idp-desc', style: { marginTop: '2px' } }, '写一条遇到两难时它先顾什么。可以点下面模板一键填入，或回答三个小问题生成草稿，也可以直接写。'),
                h('div', { className: 'ai-idp-soul-tpl' },
                  SOUL_TEMPLATES.map(function (t) {
                    return h('button', {
                      key: t.key,
                      type: 'button',
                      className: 'ai-idp-btn',
                      onClick: function (ev) {
                        var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                        var ta = box ? box.querySelector('textarea[data-soul-text]') : null
                        if (ta) ta.value = t.text
                      },
                    }, t.label)
                  })),
                h('div', { className: 'ai-idp-group', style: { marginTop: '10px' } }, '不知道怎么开始？回答三个小问题，再点「生成草稿」：'),
                SOUL_GUIDE_QUESTIONS.map(function (q) {
                  return h('div', { key: q.name, className: 'ai-idp-field', style: { marginTop: '6px' } },
                    h('label', { className: 'ai-idp-field-label' }, q.label),
                    q.options.map(function (opt) {
                      return h('label', { key: opt.value, style: { display: 'block', marginTop: '3px', fontSize: '11.5px', color: '#cfe0ef' } },
                        h('input', { type: 'radio', name: q.name, value: opt.value, defaultChecked: opt.default === true }),
                        ' ' + opt.label)
                    }))
                }),
                h('div', { className: 'ai-idp-actions', style: { justifyContent: 'flex-start', marginTop: '8px' } },
                  h('button', {
                    type: 'button',
                    className: 'ai-idp-btn',
                    onClick: function (ev) {
                      var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                      if (!box) return
                      var parts = []
                      for (var qi = 0; qi < SOUL_GUIDE_QUESTIONS.length; qi++) {
                        var q = SOUL_GUIDE_QUESTIONS[qi]
                        var checked = box.querySelector('input[name="' + q.name + '"]:checked')
                        if (checked) parts.push(checked.value)
                      }
                      var ta = box.querySelector('textarea[data-soul-text]')
                      if (ta && parts.length) ta.value = parts.join('；') + '。'
                    },
                  }, '生成草稿')),
                h('textarea', { className: 'ai-idp-textarea', placeholder: '例如：不确定时先说不确定，不猜不编。', 'data-soul-text': '1', defaultValue: soulDefault, style: { marginTop: '8px' } }),
                h('input', { className: 'ai-idp-input', placeholder: '可选：修改说明（会记进版本历史）', 'data-soul-reason': '1', style: { marginTop: '8px' } }),
                h('div', { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button',
                    className: 'ai-idp-btn-primary',
                    disabled: ui.busy !== null,
                    onClick: function (ev) {
                      var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                      if (!box) return
                      var ta = box.querySelector('textarea[data-soul-text]')
                      var reasonInput = box.querySelector('input[data-soul-reason]')
                      var text = ta ? ta.value : ''
                      if (!text || !text.trim()) { patchUi({ error: { code: 'INVALID_ARGS', message: '灵魂文本不能为空' } }); return }
                      var nowIso = new Date().toISOString()
                      var newId = 'se-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
                      var entries = (activeIdentity.soul && activeIdentity.soul.entries ? activeIdentity.soul.entries : []).map(function (e) {
                        return { id: e.id, text: e.text, addedAt: e.addedAt, source: e.source }
                      })
                      entries.push({ id: newId, text: text.trim(), addedAt: nowIso, source: 'user' })
                      writeSoulAction(activeIdentity.id, entries, reasonInput && reasonInput.value.trim() ? reasonInput.value.trim() : undefined, '已保存灵魂新版本')
                    },
                  }, '保存'))
              )
            }
            if (form.kind === 'soulEdit') {
              if (!activeIdentity) return null
              var editSoul = activeIdentity.soul || { entries: [] }
              var editEntries = editSoul.entries || []
              var etarget = null
              for (var eii = 0; eii < editEntries.length; eii++) {
                if (editEntries[eii] && editEntries[eii].id === form.id) { etarget = editEntries[eii]; break }
              }
              if (!etarget) return null
              var eold = etarget.text || ''
              return h(
                'div',
                { className: 'ai-idp-form', style: { borderTop: '1px solid rgba(157,181,205,.12)', marginTop: '8px', paddingTop: '10px' } },
                h('label', { className: 'ai-idp-field-label' }, '编辑灵魂条目'),
                h('textarea', {
                  className: 'ai-idp-textarea',
                  defaultValue: eold,
                  'data-soul-edit-text': '1',
                  onInput: function (ev) {
                    var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                    var preview = box ? box.querySelector('div[data-soul-diff]') : null
                    if (preview) preview.innerHTML = soulDiffHtml(eold, ev.target.value)
                  },
                }),
                h('div', { className: 'ai-idp-desc', style: { marginTop: '4px' } }, '红 = 删除，绿 = 新增（相对原文本逐行对比）。'),
                h('div', { className: 'ai-idp-soul-diff', 'data-soul-diff': '1', dangerouslySetInnerHTML: { __html: soulDiffHtml(eold, eold) } }),
                h('input', { className: 'ai-idp-input', placeholder: '可选：修改说明', 'data-soul-reason': '1', style: { marginTop: '8px' } }),
                h('div', { className: 'ai-idp-actions' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button',
                    className: 'ai-idp-btn-primary',
                    disabled: ui.busy !== null,
                    onClick: function (ev) {
                      var box = ev.target && ev.target.closest ? ev.target.closest('.ai-idp-form') : null
                      if (!box) return
                      var ta = box.querySelector('textarea[data-soul-edit-text]')
                      var reasonInput = box.querySelector('input[data-soul-reason]')
                      var text = ta ? ta.value : ''
                      if (!text || !text.trim()) { patchUi({ error: { code: 'INVALID_ARGS', message: '灵魂文本不能为空' } }); return }
                      var entries = (activeIdentity.soul && activeIdentity.soul.entries ? activeIdentity.soul.entries : []).map(function (e) {
                        return { id: e.id, text: e.id === form.id ? text.trim() : e.text, addedAt: e.addedAt, source: e.source }
                      })
                      writeSoulAction(activeIdentity.id, entries, reasonInput && reasonInput.value.trim() ? reasonInput.value.trim() : undefined, '已保存编辑')
                    },
                  }, '保存'))
              )
            }
            if (form.kind === 'soulDelete') {
              if (!activeIdentity) return null
              return h('div', { className: 'ai-idp-confirm' },
                h('div', { className: 'ai-idp-confirm-text' }, '确认删除这条灵魂「' + (form.text ? String(form.text).slice(0, 60) : '') + '」？删除会生成一个新版本，历史版本不会被抹掉。'),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button', className: 'ai-idp-btn-danger', disabled: ui.busy !== null,
                    onClick: function () {
                      var entries = (activeIdentity.soul && activeIdentity.soul.entries ? activeIdentity.soul.entries : []).filter(function (e) { return e.id !== form.id }).map(function (e) {
                        return { id: e.id, text: e.text, addedAt: e.addedAt, source: e.source }
                      })
                      writeSoulAction(activeIdentity.id, entries, '删除灵魂条目', '已删除灵魂条目')
                    },
                  }, '确认删除')))
            }
            if (form.kind === 'soulClear') {
              if (!activeIdentity) return null
              var curVersion = (activeIdentity.soul && activeIdentity.soul.version) || 0
              return h('div', { className: 'ai-idp-confirm' },
                h('div', { className: 'ai-idp-confirm-text' }, '确认清空全部灵魂条目？当前 v' + curVersion + ' 的所有条目会被移除，并生成一个空的新版本；历史版本不会被抹掉，仍可回到旧版。'),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button', className: 'ai-idp-btn-danger', disabled: ui.busy !== null,
                    onClick: function () { writeSoulAction(activeIdentity.id, [], '清空灵魂', '已清空灵魂') },
                  }, '确认清空')))
            }
            if (form.kind === 'soulRevert') {
              if (!activeIdentity) return null
              var rvEntries = Array.isArray(form.entries) ? form.entries : []
              return h('div', { className: 'ai-idp-confirm' },
                h('div', { className: 'ai-idp-confirm-text' }, '确认回到 v' + form.target + '？会把该版本的 ' + rvEntries.length + ' 条条目复制为新的当前版本，历史不会丢。'),
                h('div', { className: 'ai-idp-trail' },
                  h('button', { type: 'button', className: 'ai-idp-btn', onClick: function () { patchUi({ form: null }) } }, '取消'),
                  h('button', {
                    type: 'button', className: 'ai-idp-btn-primary', disabled: ui.busy !== null,
                    onClick: function () {
                      var entries = rvEntries.map(function (e) {
                        return { id: e.id, text: e.text, addedAt: e.addedAt, source: e.source || 'user' }
                      })
                      writeSoulAction(activeIdentity.id, entries, '回到 v' + form.target, '已回到 v' + form.target)
                    },
                  }, '确认回到此版')))
            }
            return null
          }

          var tabBody = null
          if (ui.tab === 'overview') tabBody = renderOverviewTab()
          else if (ui.tab === 'soul') tabBody = renderSoulTab()
          else if (ui.tab === 'capabilities') tabBody = renderCapabilitiesTab()
          else if (ui.tab === 'identity') tabBody = renderIdentityTab()
          else if (ui.tab === 'persona') tabBody = renderPersonaTab()
          else if (ui.tab === 'memory') tabBody = renderMemoryTab()
          else if (ui.tab === 'distill') tabBody = renderDistillTab()
          else if (ui.tab === 'session') tabBody = renderSessionTab()
          else if (ui.tab === 'connection') tabBody = renderConnectionTab()
          else tabBody = renderSystemTab()

          return h(
            'div',
            { className: 'ai-idp-pop ai-idp-pop-embedded', style: { maxHeight: 'calc(100vh - 120px)', overflowY: 'auto' } },
            h(
              'div',
              { className: 'ai-idp-header' },
              h('div', { className: 'ai-idp-heading' },
                h('div', { className: 'ai-idp-title' }, 'Wakefile 设置'),
                h('div', { className: 'ai-idp-subtitle' }, '全局设置 · 不绑定任何会话')),
              snap.snapshot && snap.snapshot.version
                ? h('span', { className: 'ai-idp-badge' }, 'v' + snap.snapshot.version)
                : null
            ),
            (ui.tab === 'identity' || ui.tab === 'persona' || ui.tab === 'soul' || ui.tab === 'memory' || ui.tab === 'distill')
              ? h('div', { className: 'ai-idp-form', style: { paddingBottom: '4px' } }, renderIdentityPicker())
              : null,
            h('div', { className: 'ai-idp-form', style: { paddingTop: '0', paddingBottom: '4px' } }, renderTabBar()),
            snap.status === 'loading'
              ? h('div', { className: 'ai-idp-loading' }, '正在读取设置…')
              : (snap.status === 'error'
                  ? h(AlertBlock, { error: snap.error, onRetry: function () { refreshGlobalSnapshot(rpc) } })
                  : h('div', { className: 'ai-idp-body', style: { padding: '2px 4px 10px' } },
                      ui.error ? h(AlertBlock, { error: ui.error }) : null,
                      ui.notice ? h('div', { className: 'ai-idp-saved' }, ui.notice) : null,
                      renderForm(),
                      tabBody))
          )
        }

        // Legacy alias so the settings.section registration and any older
        // reference keeps resolving; the page itself is now global.
        var SettingsSection = GlobalSettings

        function recapKey(data) {
          return data ? String(data.sessionId || '') + '|' + String(data.selectable) : 'none'
        }

        // ------------------------------------------------------------------
        // P4-D3.1: persistent persona-pack switcher in the session header.
        // Data is always fetched from the Host; the Client never chooses a
        // pack or rewrites lock files itself.
        // ------------------------------------------------------------------
        var HEADER_SLOT = 'conversation.session.header.utilities'
        var HEADER_ID = 'wakefile.pack-switcher'

        function PackSwitcher(props) {
          var sessionId = props && props.sessionId
          var rpc = props && props.rpc
          // v0.4.4: first frame from the shared per-session state cache; the
          // poll/refresh below still runs and overwrites it with fresh data.
          var snapState = useState(function () {
            var cached = cachedState(sessionId)
            return cached ? { status: 'ready', data: cached, error: null } : { status: 'loading', data: null, error: null }
          })
          var snap = snapState[0], setSnap = snapState[1]
          var uiState = useState({ open: false, busy: null, error: null, notice: '' })
          var ui = uiState[0], setUi = uiState[1]
          var rootRef = useRef(null)
          var mountedRef = useRef(true)
          var seqRef = useRef(0)
          var refreshRef = useRef(null)
          // v0.4.3 hotfix2: one state RPC in flight at a time, one polling
          // chain at a time. Rapid typing / clicking / focus must not stack
          // up overlapping "state" requests (host OOM incident 2026-12-17).
          var pollGenRef = useRef(0)
          var pollingRef = useRef(false)
          var inflightRef = useRef(null)
          var queuedRef = useRef(false)
          var lastPointerRef = useRef(0)
          var POINTER_THROTTLE_MS = 400
          var POLL_INTERVAL_MS = 1000
          var POLL_MAX_TRIES = 8

          function fetchState() {
            if (!sessionId || !mountedRef.current) return Promise.resolve(null)
            var cur = inflightRef.current
            if (cur && cur.sessionId === sessionId) return cur.promise
            seqRef.current += 1
            var mine = seqRef.current
            var entry = { sessionId: sessionId, promise: null }
            var p = rpcCall(rpc, 'state', { sessionId: sessionId }).then(function (res) {
              if (inflightRef.current === entry) inflightRef.current = null
              var current = mountedRef.current && mine === seqRef.current
              if (current) {
                if (res && res.ok) {
                  rememberState(sessionId, res.value)
                  setSnap({ status: 'ready', data: res.value, error: null })
                } else {
                  // v0.4.4: keep the old data on refresh errors (no blank flash).
                  setSnap(function (prev) { return { status: 'error', data: prev && prev.data ? prev.data : null, error: (res && res.error) || null } })
                }
              }
              // Activity arrived while this request was in flight: allow at
              // most one follow-up refresh after it settles. The caller of
              // this request still receives its own (fresh at the time) result.
              if (current && queuedRef.current) {
                queuedRef.current = false
                fetchState()
              }
              if (!current) return null
              return res || null
            })
            entry.promise = p
            inflightRef.current = entry
            return p
          }

          function refreshNow() {
            if (!sessionId || !mountedRef.current) return
            if (inflightRef.current) { queuedRef.current = true; return }
            fetchState()
          }

          function stopPoll() {
            pollGenRef.current += 1
            pollingRef.current = false
            if (refreshRef.current) { clearTimeout(refreshRef.current); refreshRef.current = null }
          }

          function startPoll() {
            // At most one polling chain per mount/session. Started once on
            // mount; nothing restarts or multiplies it.
            if (pollingRef.current) return
            pollingRef.current = true
            pollGenRef.current += 1
            var gen = pollGenRef.current
            if (refreshRef.current) { clearTimeout(refreshRef.current); refreshRef.current = null }
            var tries = 0
            function poll() {
              refreshRef.current = null
              if (!mountedRef.current || gen !== pollGenRef.current) return
              fetchState().then(function (res) {
                if (!mountedRef.current || gen !== pollGenRef.current) return
                var locked = !!(res && res.ok && res.value && res.value.selection && res.value.selection.locked)
                if (!locked && tries < POLL_MAX_TRIES) {
                  tries += 1
                  refreshRef.current = setTimeout(poll, POLL_INTERVAL_MS)
                } else {
                  pollingRef.current = false
                  refreshRef.current = null
                }
              })
            }
            poll()
          }

          useEffect(function () {
            mountedRef.current = true
            // A new session supersedes any response still in flight for the
            // previous one, and any poll chain/timer that belonged to it.
            seqRef.current += 1
            queuedRef.current = false
            lastPointerRef.current = 0
            stopPoll()
            var cached = cachedState(sessionId)
            if (cached) setSnap({ status: 'ready', data: cached, error: null })
            else setSnap({ status: 'loading', data: null, error: null })
            // The header stays mounted when a blank session sends its first
            // message and becomes locked. Refresh on user activity so the
            // switcher appears without a page reload or a session change.
            // v0.4.3 hotfix2: keydown no longer refreshes (every keystroke
            // used to start another poll chain). Mount polls once; only
            // throttled pointerdown and focus trigger extra single refreshes.
            function refreshAfterActivity(e) {
              if (!sessionId || !mountedRef.current) return
              var type = e && e.type
              if (type === 'pointerdown') {
                var now = Date.now()
                if (now - lastPointerRef.current < POINTER_THROTTLE_MS) return
                lastPointerRef.current = now
              }
              refreshNow()
            }
            // The header slot can mount at the same instant the first message
            // writes the lock; poll briefly instead of relying on a single
            // fetch that may race the host.
            startPoll()
            if (typeof document !== 'undefined') {
              document.addEventListener('pointerdown', refreshAfterActivity, true)
            }
            if (typeof window !== 'undefined') window.addEventListener('focus', refreshAfterActivity)
            return function () {
              mountedRef.current = false
              queuedRef.current = false
              stopPoll()
              if (typeof document !== 'undefined') {
                document.removeEventListener('pointerdown', refreshAfterActivity, true)
              }
              if (typeof window !== 'undefined') window.removeEventListener('focus', refreshAfterActivity)
            }
          }, [sessionId])

          useEffect(function () {
            if (!ui.open) return undefined
            function onDown(e) {
              if (rootRef.current && e && e.target && rootRef.current.contains(e.target)) return
              setUi(function (u) { return Object.assign({}, u, { open: false, error: null }) })
            }
            document.addEventListener('mousedown', onDown)
            return function () { document.removeEventListener('mousedown', onDown) }
          }, [ui.open])

          var data = snap.data
          var sel = (data && data.selection) || {}
          if (!data || sel.source !== 'locked' || sel.mode !== 'identity' || sel.error) return null
          var identity = findIdentityItem(data, sel.identityId)
          if (!identity) return null
          var packs = packsOfIdentity(data, sel.identityId)
          var current = sel.personaPack || 'default'
          var label = packDisplayFor(data, sel.identityId, current)
          // v1.2.2: 人格切换控件仅当存在非默认人格包时显示。
          var hasNonDefaultPack = packs.some(function (p) { return !(p.slug === 'default' || p.isDefault) })

          function choosePack(pack) {
            if (ui.busy || !pack || !pack.slug) return
            if (pack.slug === current) {
              setUi(function (u) { return Object.assign({}, u, { open: false, error: null }) })
              return
            }
            setUi(function (u) { return Object.assign({}, u, { busy: pack.slug, error: null, notice: '' }) })
            rpcCall(rpc, 'switchPersona', { sessionId: sessionId, personaPack: pack.slug }).then(function (res) {
              if (!mountedRef.current) return
              if (res && res.ok) {
                // The switch response is newer than any state request that
                // was still in flight before it.
                seqRef.current += 1
                setSnap({ status: 'ready', data: res.value, error: null })
                setUi(function (u) {
                  return Object.assign({}, u, {
                    busy: null,
                    error: null,
                    notice: '已切换人格包：' + packDisplayName(pack, pack.slug),
                  })
                })
              } else {
                setUi(function (u) {
                  return Object.assign({}, u, { busy: null, error: (res && res.error) || null, notice: '' })
                })
              }
            })
          }

          var btnStyle = {
            display: 'inline-flex', alignItems: 'center', gap: '6px', height: '28px', padding: '0 9px',
            border: '1px solid rgba(255,255,255,0.18)', borderRadius: '8px',
            background: 'rgba(20,22,26,0.55)', color: 'inherit', cursor: ui.busy ? 'default' : 'pointer',
            fontSize: '12px', lineHeight: '1', whiteSpace: 'nowrap',
          }
          var panelStyle = {
            position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 90, minWidth: '244px',
            background: 'rgba(22,24,28,0.97)', border: '1px solid rgba(255,255,255,0.18)',
            borderRadius: '10px', padding: '8px', boxShadow: '0 8px 24px rgba(0,0,0,0.35)',
            color: '#eef1f5', fontSize: '13px',
          }
          var rowStyle = {
            display: 'flex', width: '100%', alignItems: 'center', justifyContent: 'space-between',
            gap: '12px', padding: '8px', border: '0', borderRadius: '6px', background: 'transparent',
            color: 'inherit', cursor: 'pointer', textAlign: 'left', fontSize: '13px',
          }

          return h('div', { ref: rootRef, style: { position: 'relative', display: 'inline-flex', alignItems: 'center', gap: '8px' } },
            h('span', { className: 'ai-idp-header-identity', style: { fontSize: '12px', whiteSpace: 'nowrap', opacity: 0.85 }, title: '本会话身份已锁定' },
              h('span', { style: { opacity: 0.72 } }, '身份 '),
              h('span', {}, sel.identityName || identity.name || sel.identityId)
            ),
            hasNonDefaultPack ? h('button', {
              type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': ui.open ? 'true' : 'false',
              title: '切换本会话的人格包', disabled: !!ui.busy,
              onClick: function () {
                if (ui.busy) return
                setUi(function (u) { return Object.assign({}, u, { open: !u.open, error: null, notice: '' }) })
              },
              style: btnStyle,
            },
              h('span', { style: { opacity: 0.72 } }, '人格'),
              h('span', {}, label)
            ) : null,
            ui.open ? h('div', { role: 'dialog', 'aria-label': '切换人格包', style: panelStyle },
              h('div', { style: { padding: '2px 8px 6px', fontWeight: 600 } }, '切换本会话人格包'),
              ui.error ? h('div', { role: 'alert', style: { padding: '4px 8px 6px', color: '#ff9a9a', fontSize: '12px' } }, errorDetail(ui.error)) : null,
              packs.map(function (p) {
                var isCurrent = p.slug === current
                return h('button', {
                  key: p.slug, type: 'button', disabled: !!ui.busy,
                  'aria-current': isCurrent ? 'true' : undefined,
                  onClick: function () { choosePack(p) },
                  style: Object.assign({}, rowStyle, isCurrent ? { background: 'rgba(255,255,255,0.12)' } : {}),
                },
                  h('span', {}, packDisplayName(p, p.slug)),
                  h('span', { style: { opacity: 0.78, fontSize: '12px' } },
                    ui.busy === p.slug ? '切换中…' : (isCurrent ? '当前' : '切换')
                  )
                )
              }),
              ui.notice ? h('div', { role: 'status', 'aria-live': 'polite', style: { padding: '6px 8px 2px', color: '#8fe3a4', fontSize: '12px' } }, ui.notice) : null
            ) : null
          )
        }

        // ------------------------------------------------------------------
        // Plugin surface
        // ------------------------------------------------------------------
        var exportsObject = {
          inject: ['slots', 'connection'],
          apply: function apply(ctx) {
            if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function') {
              warn('slots service is unavailable; identity picker is not registered.')
              return
            }
            try {
              ctx.slots.inject(SLOT, function () {
                try {
                  return ctx.slots.register(
                    {
                      name: SLOT,
                      id: SLOT_ID,
                      order: 100,
                      label: '身份',
                      inject: function (sessionId) {
                        var rpc = null
                        try {
                          if (ctx.connection && ctx.connection.rpc) rpc = ctx.connection.rpc
                        } catch (ignored) {
                          rpc = null
                        }
                        return { sessionId: sessionId, rpc: rpc }
                      },
                    },
                    IdentityPicker
                  )
                } catch (error) {
                  warn('identity picker slot registration failed', error)
                  return function () {}
                }
              })
            } catch (error) {
              warn('cannot wait for ' + SLOT, error)
            }
            try {
              ctx.slots.inject(HEADER_SLOT, function () {
                try {
                  return ctx.slots.register(
                    {
                      name: HEADER_SLOT,
                      id: HEADER_ID,
                      order: 100,
                      label: '人格',
                      inject: function (sessionId) {
                        var rpc = null
                        try {
                          if (ctx.connection && ctx.connection.rpc) rpc = ctx.connection.rpc
                        } catch (ignored) {
                          rpc = null
                        }
                        return { sessionId: sessionId, rpc: rpc }
                      },
                    },
                    PackSwitcher
                  )
                } catch (error) {
                  warn('persona pack switcher slot registration failed', error)
                  return function () {}
                }
              })
            } catch (error) {
              warn('cannot wait for ' + HEADER_SLOT, error)
            }
            try {
              ctx.slots.inject(SETTINGS_SLOT, function () {
                try {
                  var rpc = null
                  try {
                    if (ctx.connection && ctx.connection.rpc) rpc = ctx.connection.rpc
                  } catch (ignored) {
                    rpc = null
                  }
                  return ctx.slots.register(
                    {
                      name: SETTINGS_SLOT,
                      id: SETTINGS_ID,
                      order: 101,
                      label: 'Wakefile 设置',
                    },
                    function (props) {
                      var liveRpc = rpc
                      try {
                        if (!liveRpc && ctx.connection && ctx.connection.rpc) liveRpc = ctx.connection.rpc
                      } catch (ignored) {
                        liveRpc = null
                      }
                      return h(SettingsSection, Object.assign({}, props || {}, { rpc: liveRpc }))
                    }
                  )
                } catch (error) {
                  warn('settings section registration failed', error)
                  return function () {}
                }
              })
            } catch (error) {
              warn('cannot wait for ' + SETTINGS_SLOT, error)
            }
            // v1.3.0: warm the global settings snapshot once when the Web
            // client starts, so opening 设置 never begins with a spinner.
            try {
              var bootRpc = null
              try {
                if (ctx.connection && ctx.connection.rpc) bootRpc = ctx.connection.rpc
              } catch (ignored) {
                bootRpc = null
              }
              if (bootRpc) fetchGlobalSnapshot(bootRpc)
            } catch (ignored) {
              /* prefetch is best-effort; the settings page retries on demand */
            }
          },
        }
        try {
          Object.defineProperty(exportsObject, '__test', {
            enumerable: false,
            configurable: false,
            writable: false,
          value: {
            deriveChip: deriveChip,
              errorTitle: errorTitle,
              errorDetail: errorDetail,
              candidateText: CANDIDATE_TEXT,
              evidenceLabel: evidenceLabel,
              candidateKindLabel: candidateKindLabel,
              candidateErrorDetail: candidateErrorDetail,
              formatTime: formatTime,
              firstChar: firstChar,
              computePos: computePos,
              workspaceBadge: workspaceBadge,
              defaultDescription: defaultDescription,
            currentChecked: currentChecked,
            rememberCatalog: rememberCatalog,
            catalogCache: catalogCache,
            rememberState: rememberState,
            cachedState: cachedState,
            stateCache: stateCache,
            forgetState: forgetState,
            STATE_CACHE_MAX: STATE_CACHE_MAX,
                wsKeyForSession: wsKeyForSession,
            buildSeed: buildSeed,
            seedForSession: seedForSession,
              buildAnchorModel: buildAnchorModel,
              anchorMatches: anchorMatches,
              anchorSuccessorText: anchorSuccessorText,
              packDisplayName: packDisplayName,
              packSuffix: packSuffix,
              packsOfIdentity: packsOfIdentity,
              effectivePackChoice: effectivePackChoice,
              slot: SLOT,
              slotId: SLOT_ID,
              headerSlot: HEADER_SLOT,
              headerId: HEADER_ID,
              settingsSlot: SETTINGS_SLOT,
              settingsId: SETTINGS_ID,
              rpcChannel: RPC_CHANNEL,
              styleId: STYLE_ID,
            },
          })
        } catch (ignored) {
          /* test hook is optional */
        }
        return exportsObject
      },
    })
  } catch (error) {
    try {
      if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
        console.warn('[wakefile] client bundle load failed:', error)
      }
    } catch (ignoredOuter) {
      /* nothing left to contain */
    }
  }
})()
