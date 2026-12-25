/**
 * dsh-xunlei-updater — Client half.
 *
 * 侧栏入口 + 主区域面板：列出迅雷分享里的文件（按日期文件夹分组），点击即可下载并
 * 解压到工作区的「下载」文件夹；打开面板时若检查到新文件会询问一次；自动任务
 * 每天 01:00 检测（DSH 运行时由插件执行；DSH 关闭时由 standalone/run.mjs 的
 * 系统计划任务执行，见 README）。
 *
 * 所有数据都来自本插件 Host 半部的同源路由 /xunlei-updater/api/*。
 * 模块加载时不发请求、不注入样式：一切在面板挂载后发生。
 */
window.__ModuleLoader__.load({
  id: 'dsh-xunlei-updater',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'dsh-xunlei-updater'
    const PANEL_ID = 'xunlei'
    const API = '/xunlei-updater/api'
    const RUNNING = new Set(['queued', 'restoring', 'downloading', 'extracting'])

    /* ------------------------------------------------------------------ i18n */

    const ZH = {
      nav: '迅雷转存',
      title: '迅雷转存更新',
      shareLine: '分享「{title}」· 共享者：{name}',
      addPlaceholder: '粘贴迅雷分享链接或整段分享口令（可带提取码），回车或点「添加分享」',
      addBtn: '添加分享',
      adding: '正在添加…',
      addEmpty: '请先粘贴迅雷分享链接',
      shareAdded: '已添加分享「{title}」（{n} 个文件）',
      shareAddedQueued: '已添加分享「{title}」，开始下载 {n} 个文件',
      shareFiles: '{n} 个文件',
      shareNew: '{n} 新',
      shareFailed: '{n} 失败',
      sharesCount: '{n} 个分享',
      removeShare: '移除',
      removeShareConfirm: '从面板移除分享「{title}」？已下载的文件会保留，但之后不再检查/下载它的更新。',
      noShares: '还没有添加分享：把迅雷分享链接粘贴到上面的输入框，点「添加分享」就会自动拉取文件列表并下载其中的文件。',
      copy: '复制链接',
      copied: '已复制',
      openShare: '打开分享页',
      check: '检查更新',
      checking: '正在检查更新…',
      checkingBtn: '检查中…',
      checkLine: '上次检查：{time}',
      neverChecked: '尚未检查更新',
      newCount: '发现 {n} 个新文件',
      busy: '任务运行中（{n}）',
      upToDate: '已是最新',
      credsMissing: '未登录',
      newPrompt: '发现 {n} 个新文件：{names}。是否立即下载并解压？',
      downloadAll: '立即下载并解压',
      later: '稍后',
      downloadNew: '下载新文件（{n}）',
      downloadExtract: '下载并解压',
      download: '下载',
      redownload: '重新下载',
      retry: '重试',
      processing: '处理中…',
      'status.done': '已下载',
      'status.failed': '失败',
      'status.queued': '排队中',
      'status.restoring': '转存中',
      'status.downloading': '下载中 {pct}%',
      'status.extracting': '解压中',
      'status.isNew': '新文件',
      'status.pending': '未下载',
      outputs: '已解压：{names}',
      groupMeta: '{n} 个文件 · {size}',
      filesSummary: '{files} 个文件 · {newCount} 个新文件',
      autoOn: '自动任务：每日 {time} 检查 · 每周{day} {repairTime} 修复（开）',
      autoOff: '自动任务：已关闭',
      autoNone: '自动任务尚未运行',
      autoRunning: '自动任务进行中…',
      autoLast: '上次自动检测：{time}，发现 {found} 个新文件，成功 {downloaded} 个，失败 {failed} 个',
      autoFailed: '上次自动检测失败（{time}）：{message}',
      autoHint: '自动任务：每天 {time} 检查并下载新文件；每周{day} {repairTime} 自动重试失败项、补做错过的检测；之后由 AI 修复任务处理仍失败的新格式。DSH 运行时由插件执行；DSH 关闭时由已安装的独立脚本执行（standalone\\install-autostart.ps1）。',
      repairRunning: '自动修复进行中…',
      repairLast: '上次自动修复：{time}，重试 {retried} 个，成功 {fixed} 个，失败 {failed} 个',
      repairFailed: '上次自动修复失败（{time}）：{message}',
      retryFailed: '重试失败项（{n}）',
      markSeen: '全部标为已下载（{n}）',
      markSeenConfirm: '把当前列表里的 {n} 个未下载文件都标记为已下载？之后只下载新增的文件。',
      markOne: '标为已下载',
      markOneHint: '我已经手动下载过这个文件（如手机端迅雷），标记为已下载后不会再自动下载它',
      downloadDirLine: '下载目录：{dir}（解压完成后进入各日期子文件夹）',
      shareHint: '文件会先转存到你的迅雷云盘再下载，解压完成后压缩包与云盘临时副本都会删除。',
      logs: '运行日志',
      noLogs: '暂无日志',
      noFiles: '这个分享里还没有文件',
      notConfigured: '未找到迅雷账号凭据：请先在迅雷客户端登录，或把凭据文件放到 {file}',
      errorLabel: '出错了：{message}',
      loading: '正在读取…',
      pkg: '压缩包',
    }

    const EN = {
      nav: 'Xunlei',
      title: 'Xunlei Share Updates',
      shareLine: 'Share "{title}" · by {name}',
      addPlaceholder: 'Paste a Xunlei share link or full share text (pass code included), then press Enter or click "Add share"',
      addBtn: 'Add share',
      adding: 'Adding…',
      addEmpty: 'Paste a Xunlei share link first',
      shareAdded: 'Added share "{title}" ({n} files)',
      shareAddedQueued: 'Added share "{title}", downloading {n} file(s)',
      shareFiles: '{n} file(s)',
      shareNew: '{n} new',
      shareFailed: '{n} failed',
      sharesCount: '{n} share(s)',
      removeShare: 'Remove',
      removeShareConfirm: 'Remove share "{title}" from the panel? Downloaded files stay on disk, but its updates will no longer be checked or downloaded.',
      noShares: 'No share added yet: paste a Xunlei share link in the box above and click "Add share" to load its file list and download its files.',
      copy: 'Copy link',
      copied: 'Copied',
      openShare: 'Open share page',
      check: 'Check for updates',
      checking: 'Checking for updates…',
      checkingBtn: 'Checking…',
      checkLine: 'Last checked: {time}',
      neverChecked: 'Not checked yet',
      newCount: '{n} new file(s) found',
      busy: 'Working ({n})',
      upToDate: 'Up to date',
      credsMissing: 'Not signed in',
      newPrompt: '{n} new file(s): {names}. Download and extract them now?',
      downloadAll: 'Download & extract now',
      later: 'Later',
      downloadNew: 'Download new files ({n})',
      downloadExtract: 'Download & extract',
      download: 'Download',
      redownload: 'Download again',
      retry: 'Retry',
      processing: 'Working…',
      'status.done': 'Downloaded',
      'status.failed': 'Failed',
      'status.queued': 'Queued',
      'status.restoring': 'Saving to cloud',
      'status.downloading': 'Downloading {pct}%',
      'status.extracting': 'Extracting',
      'status.isNew': 'New',
      'status.pending': 'Not downloaded',
      outputs: 'Extracted: {names}',
      groupMeta: '{n} files · {size}',
      filesSummary: '{files} files · {newCount} new',
      autoOn: 'Auto task: daily {time} check · weekly {day} {repairTime} repair (on)',
      autoOff: 'Auto task: off',
      autoNone: 'Auto task has not run yet',
      autoRunning: 'Auto task running…',
      autoLast: 'Last auto check: {time}, {found} new, {downloaded} done, {failed} failed',
      autoFailed: 'Last auto check failed ({time}): {message}',
      autoHint: 'Auto tasks: every day at {time} it checks and downloads new files; every {day} at {repairTime} it retries failed items and catches up a missed check; an AI repair task then handles new archive formats that still fail. The plugin runs them while DSH is running; an installed standalone script (standalone\\install-autostart.ps1) runs them when DSH is closed.',
      repairRunning: 'Auto repair running…',
      repairLast: 'Last auto repair: {time}, {retried} retried, {fixed} fixed, {failed} failed',
      repairFailed: 'Last auto repair failed ({time}): {message}',
      retryFailed: 'Retry failed ({n})',
      markSeen: 'Mark all downloaded ({n})',
      markSeenConfirm: 'Mark {n} not-yet-downloaded file(s) as downloaded? Only newly added files will be downloaded afterwards.',
      markOne: 'Mark downloaded',
      markOneHint: 'I already downloaded this file manually (e.g. on the phone); marking it avoids downloading it again',
      downloadDirLine: 'Download folder: {dir} (files land in per-date subfolders after extraction)',
      shareHint: 'Files are saved to your Xunlei cloud first, then downloaded; archives and temporary cloud copies are deleted after extraction.',
      logs: 'Logs',
      noLogs: 'No logs yet',
      noFiles: 'This share has no files',
      notConfigured: 'Xunlei credentials not found: sign in with the Xunlei client first, or put a credentials file at {file}',
      errorLabel: 'Error: {message}',
      loading: 'Loading…',
      pkg: 'archive',
    }

    const DICTS = { zh: ZH, en: EN }

    /* ------------------------------------------------------------------- css */

    const CSS = `
.xlu-root { height: 100%; overflow-y: auto; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.xlu-inner { max-width: 1120px; margin: 0 auto; padding: 24px 28px 56px; display: flex; flex-direction: column; gap: 12px; }
.xlu-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.xlu-title { font-size: 20px; font-weight: 650; letter-spacing: .01em; margin: 0; }
.xlu-sub { font-size: 12px; color: var(--dsw-alias-label-secondary); line-height: 1.65; word-break: break-all; }
.xlu-link { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; }
.xlu-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.xlu-spacer { flex: 1; }
.xlu-btn { appearance: none; font: inherit; font-size: 12.5px; line-height: 1; padding: 8px 13px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-primary); cursor: pointer; transition: background .12s ease, opacity .12s ease; white-space: nowrap; }
.xlu-btn:hover:not([disabled]) { background: var(--dsw-alias-bg-layer-2); }
.xlu-btn[disabled] { opacity: .5; cursor: default; }
.xlu-btn-primary { background: var(--dsw-alias-brand-primary); border-color: transparent; color: var(--dsw-alias-label-primary-foreground); font-weight: 600; }
.xlu-btn-primary:hover:not([disabled]) { background: var(--dsw-alias-brand-primary); opacity: .92; }
.xlu-btn-sm { font-size: 12px; padding: 6px 10px; }
.xlu-linkbtn { text-decoration: none; display: inline-flex; align-items: center; }
.xlu-chip { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; line-height: 1; padding: 5px 10px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.xlu-chip-ok { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }
.xlu-chip-warn { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }
.xlu-chip-err { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.xlu-chip-run { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.xlu-addbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.xlu-input { flex: 1; min-width: 240px; box-sizing: border-box; font: inherit; font-size: 12.5px; line-height: 1.4; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); outline: none; }
.xlu-input:focus { border-color: var(--dsw-alias-brand-primary); }
.xlu-input::placeholder { color: var(--dsw-alias-label-secondary); }
.xlu-shares { display: flex; flex-wrap: wrap; gap: 6px; }
.xlu-share { display: inline-flex; align-items: center; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; background: transparent; overflow: hidden; }
.xlu-share-active { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-1); }
.xlu-share-btn { appearance: none; background: transparent; border: 0; color: inherit; font: inherit; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; font-size: 12px; line-height: 1; white-space: nowrap; }
.xlu-share-btn:hover { background: var(--dsw-alias-bg-layer-2); }
.xlu-share-title { font-weight: 600; max-width: 220px; overflow: hidden; text-overflow: ellipsis; }
.xlu-share-meta { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.xlu-share-new { font-size: 11px; color: var(--dsw-alias-brand-primary); font-weight: 600; }
.xlu-share-err { font-size: 11px; color: var(--dsw-alias-state-error-primary); }
.xlu-share-x { appearance: none; background: transparent; border: 0; border-left: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; line-height: 1; cursor: pointer; padding: 6px 9px; align-self: stretch; }
.xlu-share-x:hover { color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-layer-2); }
.xlu-notice { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1); font-size: 12.5px; line-height: 1.55; }
.xlu-notice-err { border-color: var(--dsw-alias-state-error-primary); }
.xlu-notice-warn { border-color: var(--dsw-alias-state-warn-primary); }
.xlu-notice-ok { border-color: var(--dsw-alias-state-success-primary); }
.xlu-notice-new { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-1); }
.xlu-notice-grow { flex: 1; min-width: 200px; word-break: break-word; }
.xlu-group { border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.xlu-group-head { display: flex; align-items: center; gap: 8px; width: 100%; box-sizing: border-box; padding: 10px 12px; background: transparent; border: 0; color: inherit; font: inherit; cursor: pointer; text-align: left; }
.xlu-group-head:hover { background: var(--dsw-alias-bg-layer-2); }
.xlu-group-title { font-size: 13px; font-weight: 600; }
.xlu-group-meta { font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.xlu-file { border-top: 1px solid var(--dsw-alias-border-l1); padding: 9px 12px; display: flex; flex-direction: column; gap: 7px; }
.xlu-file-row { display: flex; align-items: center; gap: 10px; }
.xlu-file-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.xlu-file-name { font-size: 12.5px; line-height: 1.45; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.xlu-file-meta { font-size: 11px; color: var(--dsw-alias-label-secondary); display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.xlu-file-error { font-size: 11.5px; color: var(--dsw-alias-state-error-primary); word-break: break-word; }
.xlu-file-outputs { font-size: 11.5px; color: var(--dsw-alias-state-success-primary); word-break: break-word; }
.xlu-file-side { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.xlu-badge { font-size: 11px; line-height: 1; padding: 5px 8px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.xlu-badge-new { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); font-weight: 600; }
.xlu-badge-run { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.xlu-badge-done { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }
.xlu-badge-err { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.xlu-progress { height: 4px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
.xlu-progress-bar { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary); transition: width .3s ease; }
.xlu-note { font-size: 11.5px; line-height: 1.65; color: var(--dsw-alias-label-secondary); padding: 9px 12px; border: 1px dashed var(--dsw-alias-border-l1); border-radius: 10px; display: flex; flex-direction: column; gap: 2px; }
.xlu-logs { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); padding: 10px 12px; display: flex; flex-direction: column; gap: 4px; max-height: 240px; overflow-y: auto; }
.xlu-log-line { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); word-break: break-word; }
.xlu-log-err { color: var(--dsw-alias-state-error-primary); }
.xlu-log-ok { color: var(--dsw-alias-state-success-primary); }
.xlu-crash { max-width: 100%; margin: 0; padding: 10px 12px; overflow: auto; white-space: pre-wrap; word-break: break-word; font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--dsw-alias-state-error-primary); }
.xlu-center { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 48px 16px; text-align: center; font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
@media (max-width: 720px) {
  .xlu-inner { padding: 16px 14px 40px; }
  .xlu-file-side { flex-direction: column; align-items: flex-end; gap: 5px; }
}
`

    /* --------------------------------------------------------------- helpers */

    function pick(dict, key) {
      const value = dict && dict[key]
      return typeof value === 'string' && value.length > 0 ? value : key
    }

    function format(template, values) {
      let out = template
      for (const name of Object.keys(values)) out = out.split(`{${name}}`).join(String(values[name]))
      return out
    }

    function asText(value) {
      if (typeof value === 'string') return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      return ''
    }

    function messageOf(failure) {
      if (!failure) return 'unknown error'
      if (typeof failure === 'string') return failure
      return asText(failure.message) || String(failure)
    }

    function fmtSize(bytes) {
      const n = Number(bytes) || 0
      if (n <= 0) return '-'
      if (n < 1024) return `${n} B`
      if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`
      if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`
      return `${(n / 1073741824).toFixed(2)} GB`
    }

    function pad2(value) {
      return String(value).padStart(2, '0')
    }

    function fmtTime(ts) {
      const n = Number(ts)
      if (!Number.isFinite(n) || n <= 0) return '-'
      const date = new Date(n)
      return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    }

    function fmtClock(ts) {
      const n = Number(ts)
      if (!Number.isFinite(n) || n <= 0) return ''
      const date = new Date(n)
      return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    }

    async function requestJson(path, init) {
      const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init })
      const raw = await response.text()
      let body = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        body = null
      }
      if (!body || typeof body !== 'object') {
        throw new Error(response.ok ? '服务返回了无法解析的内容' : `HTTP ${response.status}`)
      }
      if (body.ok !== true) {
        const message = body.error && body.error.message ? body.error.message : `HTTP ${response.status}`
        throw new Error(message)
      }
      return body
    }

    function postJson(path, payload) {
      return requestJson(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload || {}),
      })
    }

    function statusBadge(file, t, tf) {
      if (file.status === 'done') return { cls: 'xlu-badge xlu-badge-done', text: t('status.done') }
      if (file.status === 'failed') return { cls: 'xlu-badge xlu-badge-err', text: t('status.failed') }
      if (file.status === 'queued') return { cls: 'xlu-badge xlu-badge-run', text: t('status.queued') }
      if (file.status === 'restoring') return { cls: 'xlu-badge xlu-badge-run', text: t('status.restoring') }
      if (file.status === 'downloading') {
        return {
          cls: 'xlu-badge xlu-badge-run',
          text: tf('status.downloading', { pct: String(Math.round((Number(file.progress) || 0) * 100)) }),
        }
      }
      if (file.status === 'extracting') return { cls: 'xlu-badge xlu-badge-run', text: t('status.extracting') }
      if (file.isNew) return { cls: 'xlu-badge xlu-badge-new', text: t('status.isNew') }
      return { cls: 'xlu-badge', text: t('status.pending') }
    }

    /* ---------------------------------------------------------------- icons */

    function XunleiIcon(props) {
      const size = props && Number.isFinite(props.size) ? props.size : 18
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', {
          d: 'M7 17.5h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.2 8.6 4.5 4.5 0 0 0 7 17.5Z',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M12 9.4v5.3', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        h('path', {
          d: 'm9.8 12.3 2.2 2.3 2.2-2.3',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    /* -------------------------------------------------------------- boundary */

    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null, info: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        this.setState({ error: error || new Error('unknown'), info: info || null })
        try {
          console.error('[dsh-xunlei-updater] panel render failed', error)
        } catch {
          /* ignore */
        }
      }

      render() {
        if (!this.state.error) return this.props.children
        const detail = String((this.state.error && (this.state.error.stack || this.state.error.message)) || this.state.error)
        const stack = this.state.info && this.state.info.componentStack ? String(this.state.info.componentStack) : ''
        return h(
          'div',
          { className: 'xlu-root' },
          h('style', null, CSS),
          h(
            'div',
            { className: 'xlu-inner' },
            h('div', { className: 'xlu-title' }, '迅雷转存更新 — 面板渲染出错'),
            h('pre', { className: 'xlu-crash' }, `Error: ${detail}\n\nComponent stack:${stack}`),
          ),
        )
      }
    }

    /* ----------------------------------------------------------------- panel */

    function XunleiPanel(props) {
      const dict = props.dict || ZH
      const translate = props.translate || null

      const t = useCallback(
        (key) => {
          if (translate) {
            const value = asText(translate(key))
            if (value && value !== key) return value
          }
          return pick(dict, key)
        },
        [dict, translate],
      )
      const tf = useCallback((key, values) => format(t(key), values || {}), [t])

      const [state, setState] = useState(null)
      const [checking, setChecking] = useState(false)
      const [error, setError] = useState('')
      const [actionError, setActionError] = useState('')
      const [asking, setAsking] = useState(null)
      const [collapsed, setCollapsed] = useState({})
      const [showLogs, setShowLogs] = useState(false)
      const [copied, setCopied] = useState(false)
      const [linkInput, setLinkInput] = useState('')
      const [addingShare, setAddingShare] = useState(false)
      const [notice, setNotice] = useState('')
      const askedRef = useRef(false)
      const copiedTimer = useRef(null)

      const applyState = useCallback((data) => {
        setState(data)
        if (data && Array.isArray(data.newFiles) && data.newFiles.length === 0) setAsking(null)
      }, [])

      const maybeAsk = useCallback((data) => {
        if (askedRef.current) return
        if (data && Array.isArray(data.newFiles) && data.newFiles.length > 0) {
          askedRef.current = true
          setAsking({ files: data.newFiles })
        }
      }, [])

      useEffect(() => {
        let cancelled = false
        async function bootstrap() {
          try {
            const initial = await requestJson(`${API}/state`)
            if (!cancelled) applyState(initial)
          } catch (failure) {
            if (!cancelled) setError(messageOf(failure))
          }
          if (cancelled) return
          setChecking(true)
          try {
            const data = await postJson(`${API}/check`, {})
            if (cancelled) return
            applyState(data)
            setError('')
            maybeAsk(data)
          } catch (failure) {
            if (!cancelled) setError(messageOf(failure))
          } finally {
            if (!cancelled) setChecking(false)
          }
        }
        void bootstrap()
        return () => {
          cancelled = true
          if (copiedTimer.current) clearTimeout(copiedTimer.current)
        }
      }, [applyState, maybeAsk])

      const busy = Boolean(state && (state.busy || (Number(state.pending) || 0) > 0))
      useEffect(() => {
        if (!busy) return undefined
        const timer = setInterval(() => {
          requestJson(`${API}/state`)
            .then((data) => applyState(data))
            .catch(() => {})
        }, 800)
        return () => clearInterval(timer)
      }, [busy, applyState])
      // While files are failed (e.g. waiting for the 2 AM repair pass or a
      // manual retry request), keep the view in sync without hammering the API.
      const hasFailed = Boolean(
        state &&
          ((Number(state.failedTotal) || 0) > 0 ||
            (Array.isArray(state.files) && state.files.some((file) => file.status === 'failed'))),
      )
      useEffect(() => {
        if (!hasFailed || busy) return undefined
        const timer = setInterval(() => {
          requestJson(`${API}/state`)
            .then((data) => applyState(data))
            .catch(() => {})
        }, 3000)
        return () => clearInterval(timer)
      }, [hasFailed, busy, applyState])

      const refresh = useCallback(async () => {
        if (checking) return
        setChecking(true)
        setError('')
        try {
          const data = await postJson(`${API}/check`, {})
          applyState(data)
          maybeAsk(data)
        } catch (failure) {
          setError(messageOf(failure))
        } finally {
          setChecking(false)
        }
      }, [applyState, checking, maybeAsk])

      const downloadFile = useCallback(
        async (id) => {
          setActionError('')
          try {
            const data = await postJson(`${API}/download`, { id })
            applyState(data)
          } catch (failure) {
            setActionError(messageOf(failure))
          }
        },
        [applyState],
      )

      const downloadAllNew = useCallback(async () => {
        setAsking(null)
        setActionError('')
        try {
          const data = await postJson(`${API}/download-new`, {})
          applyState(data)
        } catch (failure) {
          setActionError(messageOf(failure))
        }
      }, [applyState])

      const toggleAuto = useCallback(async () => {
        if (!state) return
        setActionError('')
        try {
          const enabled = !(state.auto && state.auto.enabled)
          const data = await postJson(`${API}/auto`, { enabled })
          applyState(data)
        } catch (failure) {
          setActionError(messageOf(failure))
        }
      }, [applyState, state])

      const repairNow = useCallback(async () => {
        setActionError('')
        try {
          const data = await postJson(`${API}/repair`, {})
          applyState(data)
        } catch (failure) {
          setActionError(messageOf(failure))
        }
      }, [applyState])

      const markSeen = useCallback(async () => {
        setActionError('')
        const files = state && Array.isArray(state.files) ? state.files : []
        const unseen = files.filter((file) => file.status !== 'done' || file.isNew).length
        if (unseen > 0 && typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm(tf('markSeenConfirm', { n: String(unseen) }))) return
        }
        try {
          const data = await postJson(`${API}/seen`, {})
          applyState(data)
        } catch (failure) {
          setActionError(messageOf(failure))
        }
      }, [applyState, state, tf])

      const markFile = useCallback(async (fileId) => {
        setActionError('')
        try {
          const data = await postJson(`${API}/seen`, { id: fileId })
          applyState(data)
        } catch (failure) {
          setActionError(messageOf(failure))
        }
      }, [applyState])

      const addShare = useCallback(async () => {
        const input = asText(linkInput).trim()
        if (!input) {
          setActionError(t('addEmpty'))
          return
        }
        setActionError('')
        setNotice('')
        setAddingShare(true)
        try {
          const data = await postJson(`${API}/share`, { url: input })
          applyState(data)
          setLinkInput('')
          const added = data.added || null
          if (added) {
            const title = added.title || added.rootName || added.shareId || ''
            const queued = Number(added.queued) || 0
            setNotice(
              queued > 0
                ? tf('shareAddedQueued', { title, n: String(queued) })
                : tf('shareAdded', { title, n: String(added.fileCount || 0) }),
            )
          }
        } catch (failure) {
          setActionError(messageOf(failure))
        } finally {
          setAddingShare(false)
        }
      }, [applyState, linkInput, t, tf])

      const selectShare = useCallback(async (shareId) => {
        setActionError('')
        try {
          const data = await postJson(`${API}/share/select`, { shareId })
          applyState(data)
        } catch (failure) {
          setActionError(messageOf(failure))
        }
      }, [applyState])

      const removeShare = useCallback(async (item) => {
        const title = item.title || item.rootName || item.shareId
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm(tf('removeShareConfirm', { title }))) return
        }
        setActionError('')
        setNotice('')
        try {
          const data = await postJson(`${API}/share/remove`, { shareId: item.shareId })
          applyState(data)
        } catch (failure) {
          setActionError(messageOf(failure))
        }
      }, [applyState, tf])

      const copyLink = useCallback((value) => {
        if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return
        navigator.clipboard
          .writeText(value)
          .then(() => {
            setCopied(true)
            if (copiedTimer.current) clearTimeout(copiedTimer.current)
            copiedTimer.current = setTimeout(() => setCopied(false), 1500)
          })
          .catch(() => {})
      }, [])

      const allFiles = state && Array.isArray(state.files) ? state.files : []
      const groups = useMemo(() => {
        const map = new Map()
        for (const file of allFiles) {
          const key = `${Number(file.folderIndex) || 0}|${file.folder || ''}`
          if (!map.has(key)) map.set(key, { key, order: Number(file.folderIndex) || 0, name: file.folder || '未分组', files: [] })
          map.get(key).files.push(file)
        }
        const list = [...map.values()]
        list.sort((a, b) => {
          if (a.order !== b.order) return a.order - b.order
          return String(a.name).localeCompare(String(b.name), 'zh-CN')
        })
        return list
      }, [allFiles])

      if (!state) {
        return h(
          'div',
          { className: 'xlu-root' },
          h('style', null, CSS),
          h(
            'div',
            { className: 'xlu-inner' },
            h(
              'div',
              { className: 'xlu-center' },
              h('div', null, error ? tf('errorLabel', { message: error }) : t('loading')),
              error
                ? h(
                    'button',
                    {
                      className: 'xlu-btn',
                      onClick: () => {
                        setError('')
                        void refresh()
                      },
                    },
                    t('retry'),
                  )
                : null,
            ),
          ),
        )
      }

      const auto = state.auto || null
      const autoTime = auto ? `${pad2(auto.hour)}:00` : '01:00'
      const repairTime = auto && Number.isFinite(Number(auto.repairHour)) ? `${pad2(auto.repairHour)}:00` : '02:00'
      const repairDayIndex =
        auto && Number.isFinite(Number(auto.repairDay)) ? ((Number(auto.repairDay) % 7) + 7) % 7 : 6
      const repairDayName =
        dict === ZH
          ? ['日', '一', '二', '三', '四', '五', '六'][repairDayIndex]
          : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][repairDayIndex]
      const shares = Array.isArray(state.shares) ? state.shares : []
      const newCount = Number.isFinite(Number(state.newTotal))
        ? Number(state.newTotal)
        : Array.isArray(state.newIds)
          ? state.newIds.length
          : 0
      const activeNewCount = Number.isFinite(Number(state.activeNewCount)) ? Number(state.activeNewCount) : newCount
      const failedTotal = Number.isFinite(Number(state.failedTotal)) ? Number(state.failedTotal) : 0

      let autoLine = ''
      if (auto && auto.lastAutoResult) {
        const result = auto.lastAutoResult
        if (result.done === false) autoLine = t('autoRunning')
        else if (result.error) autoLine = tf('autoFailed', { time: fmtTime(result.at), message: result.error })
        else {
          autoLine = tf('autoLast', {
            time: fmtTime(result.at),
            found: String(result.found || 0),
            downloaded: String(result.downloaded || 0),
            failed: String(result.failed || 0),
          })
        }
      } else if (auto) {
        autoLine = t('autoNone')
      }

      let repairLine = ''
      if (auto && auto.lastRepairResult) {
        const result = auto.lastRepairResult
        if (result.done === false) repairLine = t('repairRunning')
        else if (result.error) repairLine = tf('repairFailed', { time: fmtTime(result.at), message: result.error })
        else {
          repairLine = tf('repairLast', {
            time: fmtTime(result.at),
            retried: String(result.retried || 0),
            fixed: String(result.fixed || 0),
            failed: String(result.failed || 0),
          })
        }
      }
      const failedCount = allFiles.filter((file) => file.status === 'failed').length
      const unseenCount = allFiles.filter((file) => file.status !== 'done' || file.isNew).length

      const share = state.share || null
      const header = h(
        'div',
        { className: 'xlu-head' },
        h(
          'div',
          { style: { minWidth: 0 } },
          h('div', { className: 'xlu-title' }, t('title')),
          share
            ? h(
                'div',
                { className: 'xlu-sub', style: { marginTop: 4 } },
                tf('shareLine', { title: share.title || '', name: (share.user && share.user.nickname) || '' }),
                h('br'),
                h('span', { className: 'xlu-link' }, share.url || ''),
                ' ',
                share.url
                  ? h(
                      'button',
                      { className: 'xlu-btn xlu-btn-sm', onClick: () => copyLink(share.url) },
                      copied ? t('copied') : t('copy'),
                    )
                  : null,
                ' ',
                share.url
                  ? h(
                      'a',
                      {
                        className: 'xlu-btn xlu-btn-sm xlu-linkbtn',
                        href: share.url,
                        target: '_blank',
                        rel: 'noreferrer noopener',
                      },
                      t('openShare'),
                    )
                  : null,
              )
            : null,
        ),
      )

      const statusChips = []
      if (!state.configured) statusChips.push(h('span', { key: 'cfg', className: 'xlu-chip xlu-chip-warn' }, t('credsMissing')))
      if (checking) statusChips.push(h('span', { key: 'chk', className: 'xlu-chip xlu-chip-run' }, t('checking')))
      else if (newCount > 0) statusChips.push(h('span', { key: 'new', className: 'xlu-chip xlu-chip-run' }, tf('newCount', { n: String(newCount) })))
      else statusChips.push(h('span', { key: 'ok', className: 'xlu-chip xlu-chip-ok' }, t('upToDate')))
      if (busy) statusChips.push(h('span', { key: 'busy', className: 'xlu-chip xlu-chip-run' }, tf('busy', { n: String(Number(state.pending) || 1) })))

      const shareTitleOf = (shareId) => {
        const item = shares.find((entry) => entry.shareId === shareId)
        return item ? item.title || item.rootName || item.shareId : ''
      }

      const addBar = h(
        'div',
        { className: 'xlu-addbar' },
        h('input', {
          className: 'xlu-input',
          type: 'text',
          value: linkInput,
          placeholder: t('addPlaceholder'),
          disabled: addingShare,
          onChange: (event) => setLinkInput(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void addShare()
            }
          },
        }),
        h(
          'button',
          { className: 'xlu-btn xlu-btn-primary', disabled: addingShare, onClick: () => { void addShare() } },
          addingShare ? t('adding') : t('addBtn'),
        ),
      )

      const shareRows =
        shares.length > 0
          ? h(
              'div',
              { className: 'xlu-shares' },
              shares.map((item) =>
                h(
                  'div',
                  {
                    key: item.shareId,
                    className: 'xlu-share' + (item.shareId === state.activeShareId ? ' xlu-share-active' : ''),
                  },
                  h(
                    'button',
                    {
                      className: 'xlu-share-btn',
                      title: item.url || item.shareId,
                      onClick: () => {
                        if (item.shareId !== state.activeShareId) void selectShare(item.shareId)
                      },
                    },
                    h('span', { className: 'xlu-share-title' }, item.title || item.rootName || item.shareId),
                    h('span', { className: 'xlu-share-meta' }, tf('shareFiles', { n: String(item.fileCount || 0) })),
                    Number(item.newCount) > 0
                      ? h('span', { className: 'xlu-share-new' }, tf('shareNew', { n: String(item.newCount) }))
                      : null,
                    Number(item.failedCount) > 0
                      ? h('span', { className: 'xlu-share-err' }, tf('shareFailed', { n: String(item.failedCount) }))
                      : null,
                  ),
                  h(
                    'button',
                    {
                      className: 'xlu-share-x',
                      title: t('removeShare'),
                      'aria-label': t('removeShare'),
                      onClick: () => { void removeShare(item) },
                    },
                    '✕',
                  ),
                ),
              ),
            )
          : null

      const toolbar = h(
        'div',
        { className: 'xlu-toolbar' },
        h(
          'button',
          { className: 'xlu-btn xlu-btn-primary', disabled: checking, onClick: () => { void refresh() } },
          checking ? t('checkingBtn') : t('check'),
        ),
        newCount > 0
          ? h('button', { className: 'xlu-btn', onClick: () => { void downloadAllNew() } }, tf('downloadNew', { n: String(newCount) }))
          : null,
        failedTotal > 0
          ? h('button', { className: 'xlu-btn', disabled: busy, onClick: () => { void repairNow() } }, tf('retryFailed', { n: String(failedTotal) }))
          : null,
        unseenCount > 0
          ? h('button', { className: 'xlu-btn', disabled: busy, onClick: () => { void markSeen() } }, tf('markSeen', { n: String(unseenCount) }))
          : null,
        h(
          'button',
          { className: 'xlu-btn', onClick: () => { void toggleAuto() } },
          auto && auto.enabled ? tf('autoOn', { time: autoTime, repairTime, day: repairDayName }) : t('autoOff'),
        ),
        h('span', { className: 'xlu-spacer' }),
        ...statusChips,
      )

      const summary = h(
        'div',
        { className: 'xlu-sub' },
        state.lastCheckAt ? tf('checkLine', { time: fmtTime(state.lastCheckAt) }) : t('neverChecked'),
        ' · ',
        tf('filesSummary', { files: String(allFiles.length), newCount: String(activeNewCount) }),
        shares.length > 1 ? ` · ${tf('sharesCount', { n: String(shares.length) })}` : '',
        autoLine ? ` · ${autoLine}` : '',
        repairLine ? ` · ${repairLine}` : '',
      )

      const notices = []
      if (error) notices.push(h('div', { key: 'err', className: 'xlu-notice xlu-notice-err' }, tf('errorLabel', { message: error })))
      if (actionError) notices.push(h('div', { key: 'aerr', className: 'xlu-notice xlu-notice-err' }, tf('errorLabel', { message: actionError })))
      if (notice) notices.push(h('div', { key: 'ok', className: 'xlu-notice xlu-notice-ok' }, notice))
      if (!state.configured) {
        notices.push(h('div', { key: 'cfg', className: 'xlu-notice xlu-notice-warn' }, tf('notConfigured', { file: (state.creds && state.creds.file) || '' })))
      }
      if (asking) {
        const names =
          asking.files
            .slice(0, 3)
            .map((file) => {
              const shareTitle = shares.length > 1 ? shareTitleOf(file.shareId) : ''
              return shareTitle ? `${shareTitle} · ${file.name}` : file.name
            })
            .join('、') + (asking.files.length > 3 ? ` +${asking.files.length - 3}` : '')
        notices.push(
          h(
            'div',
            { key: 'ask', className: 'xlu-notice xlu-notice-new' },
            h('span', { className: 'xlu-notice-grow' }, tf('newPrompt', { n: String(asking.files.length), names })),
            h('button', { className: 'xlu-btn xlu-btn-primary', onClick: () => { void downloadAllNew() } }, t('downloadAll')),
            h('button', { className: 'xlu-btn', onClick: () => setAsking(null) }, t('later')),
          ),
        )
      }

      function renderRow(file) {
        const running = RUNNING.has(file.status) || RUNNING.has(file.phase)
        const badge = statusBadge(file, t, tf)
        const label = running
          ? t('processing')
          : file.status === 'failed'
            ? t('retry')
            : file.status === 'done'
              ? t('redownload')
              : file.isArchive
                ? t('downloadExtract')
                : t('download')
        const primary = !running && file.status !== 'done'
        const pct = Math.max(0, Math.min(100, Math.round((Number(file.progress) || 0) * 100)))
        return h(
          'div',
          { className: 'xlu-file', key: file.id },
          h(
            'div',
            { className: 'xlu-file-row' },
            h(
              'div',
              { className: 'xlu-file-main' },
              h('div', { className: 'xlu-file-name', title: file.path || file.name }, file.name),
              h(
                'div',
                { className: 'xlu-file-meta' },
                h('span', null, fmtSize(file.size)),
                file.mtime ? h('span', null, '·', ' ', String(file.mtime).slice(0, 10)) : null,
                h('span', null, '·', ' ', file.folder || ''),
                file.isArchive ? h('span', null, '·', ' ', t('pkg')) : null,
              ),
              file.status === 'failed' && file.error ? h('div', { className: 'xlu-file-error' }, file.error) : null,
              file.status === 'done' && Array.isArray(file.outputs) && file.outputs.length > 0
                ? h('div', { className: 'xlu-file-outputs' }, tf('outputs', { names: file.outputs.join('、') }))
                : null,
            ),
            h(
              'div',
              { className: 'xlu-file-side' },
              h('span', { className: badge.cls }, badge.text),
              h(
                'button',
                {
                  className: 'xlu-btn xlu-btn-sm' + (primary ? ' xlu-btn-primary' : ''),
                  disabled: running,
                  onClick: () => { void downloadFile(file.id) },
                },
                label,
              ),
              !running && file.status !== 'done'
                ? h(
                    'button',
                    {
                      className: 'xlu-btn xlu-btn-sm',
                      title: t('markOneHint'),
                      onClick: () => { void markFile(file.id) },
                    },
                    t('markOne'),
                  )
                : null,
            ),
          ),
          running ? h('div', { className: 'xlu-progress' }, h('div', { className: 'xlu-progress-bar', style: { width: `${pct}%` } })) : null,
        )
      }

      const groupNodes = groups.map((group, index) => {
        const isCollapsed = collapsed[group.key] === undefined ? index > 0 : Boolean(collapsed[group.key])
        const totalSize = group.files.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
        return h(
          'div',
          { className: 'xlu-group', key: group.key },
          h(
            'button',
            {
              className: 'xlu-group-head',
              onClick: () => setCollapsed((prev) => ({ ...prev, [group.key]: !isCollapsed })),
              'aria-expanded': !isCollapsed,
            },
            h('span', null, isCollapsed ? '▸' : '▾'),
            h('span', { className: 'xlu-group-title' }, group.name),
            h('span', { className: 'xlu-group-meta' }, tf('groupMeta', { n: String(group.files.length), size: fmtSize(totalSize) })),
          ),
          isCollapsed ? null : group.files.map((file) => renderRow(file)),
        )
      })

      const logs = Array.isArray(state.logs) ? state.logs.slice().reverse() : []
      const logsBlock = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h(
          'button',
          { className: 'xlu-btn xlu-btn-sm', style: { alignSelf: 'flex-start' }, onClick: () => setShowLogs((value) => !value) },
          `${showLogs ? '▾' : '▸'} ${t('logs')}`,
        ),
        showLogs
          ? logs.length > 0
            ? h(
                'div',
                { className: 'xlu-logs' },
                logs.map((line, index) =>
                  h(
                    'div',
                    {
                      className: 'xlu-log-line' + (line.level === 'error' ? ' xlu-log-err' : line.level === 'success' ? ' xlu-log-ok' : ''),
                      key: `${line.t}-${index}`,
                    },
                    `${fmtClock(line.t)}  ${line.text}`,
                  ),
                ),
              )
            : h('div', { className: 'xlu-note' }, t('noLogs'))
          : null,
      )

      const note = h(
        'div',
        { className: 'xlu-note' },
        h('div', null, tf('downloadDirLine', { dir: state.downloadDir || '' })),
            h('div', null, tf('autoHint', { time: autoTime, repairTime, day: repairDayName })),
        h('div', null, t('shareHint')),
      )

      return h(
        'div',
        { className: 'xlu-root' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'xlu-inner' },
          header,
          addBar,
          shareRows,
          toolbar,
          summary,
          notices,
          allFiles.length === 0
            ? h('div', { className: 'xlu-center' }, shares.length === 0 ? t('noShares') : t('noFiles'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } }, groupNodes),
          logsBlock,
          note,
        ),
      )
    }

    /* ---------------------------------------------------------------- apply */

    function NavIcon() {
      return h('span', { className: 'xlu-nav', style: { display: 'inline-flex' } }, h(XunleiIcon, { size: 18 }))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.get('locale')
        if (locale && typeof locale.register === 'function') {
          ctx.effect(() => locale.register(NS, DICTS))
        }
        const translate = locale && typeof locale.bind === 'function' ? locale.bind(NS) : null

        function LivePanel(props) {
          const [, setRevision] = useState(0)
          useEffect(() => {
            const disposers = []
            const bump = () => setRevision((value) => value + 1)
            if (ctx && typeof ctx.on === 'function') {
              disposers.push(ctx.on('locale/change', bump))
              disposers.push(ctx.on('theme/change', bump))
            }
            return () => {
              for (const dispose of disposers) {
                if (typeof dispose === 'function') dispose()
              }
            }
          }, [])
          const snapshot = locale && typeof locale.getLocale === 'function' ? locale.getLocale() : null
          const active = (snapshot && snapshot.active) || 'zh'
          const dict = String(active).startsWith('zh') ? ZH : EN
          return h(XunleiPanel, { ...props, dict, translate })
        }

        function PanelSeat(props) {
          return h(Boundary, null, h(LivePanel, props))
        }

        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 23,
              label: () => asText(translate ? translate('nav') : pick(ZH, 'nav')),
              locale: NS,
            },
            NavIcon,
          ),
        )

        const attempts = [undefined, -1, 10]
        for (const priority of attempts) {
          try {
            ctx.slots.inject('main', () => {
              const options = { name: 'main', key: PANEL_ID, locale: NS }
              if (priority !== undefined) options.priority = priority
              return ctx.slots.register(options, PanelSeat)
            })
            break
          } catch (failure) {
            void failure
          }
        }
      },
    }
  },
})
