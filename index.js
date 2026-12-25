/**
 * dsh-xunlei-updater — Host half.
 *
 * 检测迅雷分享链接的更新：在侧栏面板列出分享里的文件，点击即可用迅雷会员账号
 * 转存→取直链→多线程下载→自动解压到工作区的「下载」文件夹，并在解压后删除压缩包。
 * 每天凌晨 1 点（DSH 运行期间）自动检测一次，有新文件就下载并解压。
 * 每周六凌晨 2 点再跑一轮自动修复（默认周六，可用 repairDay 配置）：补检、重试失败项；
 * 同时写出 repair-brief.json 供每周六 2 点后的 AI 修复任务查看，遇到新格式时可以
 * 改规则后写 repair-request.json 触发重试。
 *
 * 所有路由都在 /xunlei-updater/api 下，每个请求先过浏览器信任栅栏。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createXunleiClient, messageOf, parseShareUrl } from './lib/xunlei.js'
import { moveOutputs, unpackStage } from './lib/unpack.js'

export const name = 'dsh-xunlei-updater'
export const inject = ['webServer', 'connection']

const BASE = '/xunlei-updater/api'
const MAX_BODY_BYTES = 64 * 1024
const LOG_CAP = 80
// Optional initial share. Leave empty (the public default) and paste any share
// link in the panel; or set shareUrl / passCode in cordis.patch.yml (or
// XLU_SHARE_URL / XLU_PASS_CODE) to seed one automatically.
const DEFAULT_SHARE_URL = ''
const DEFAULT_PASS_CODE = ''

function buildShareUrl(shareId, passCode) {
  return `https://pan.xunlei.com/s/${shareId}${passCode ? `?pwd=${encodeURIComponent(passCode)}` : ''}`
}

function newShareRecord(seed) {
  return {
    shareId: '',
    passCode: '',
    url: '',
    title: '',
    rootName: '',
    user: { userId: '', nickname: '' },
    passCodeToken: '',
    order: [],
    folderMeta: [],
    folders: [],
    files: [],
    fetchedAt: 0,
    baselineAt: 0,
    lastCheckAt: 0,
    addedAt: 0,
    ...seed,
  }
}

/* ------------------------------------------------------------------ apply */

export function apply(ctx, config) {
  const store = createStore(config)

  const webServer = ctx.get('webServer')
  if (!webServer || typeof webServer.register !== 'function') {
    console.warn('[xunlei-updater] webServer 服务不可用，面板没有数据接口')
    return
  }

  ctx.effect(() =>
    webServer.register({
      kind: 'prefix',
      path: BASE,
      auth: 'required',
      handler: (req, res, peer) => {
        void handle(ctx, store, req, res, peer)
      },
    }),
  )

  ctx.effect(() => store.start())
}

/* ------------------------------------------------------------------ store */

export function createStore(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const dataDir = resolveDataDir(raw)
  const downloadDir = resolveDownloadDir(raw, dataDir)
  const stateFile = path.join(dataDir, 'state.json')
  const briefFile = path.join(dataDir, 'repair-brief.json')
  const repairRequestFile = path.join(dataDir, 'repair-request.json')
  const heartbeatFile = path.join(dataDir, 'plugin-heartbeat.json')
  fs.mkdirSync(dataDir, { recursive: true })

  const shareUrl = text(raw.shareUrl) || text(process.env.XLU_SHARE_URL) || DEFAULT_SHARE_URL
  const parsed = parseShareUrl(shareUrl)
  const passCode = text(raw.passCode) || text(process.env.XLU_PASS_CODE) || parsed.passCode || DEFAULT_PASS_CODE
  if (shareUrl && !parsed.shareId) console.warn('[xunlei-updater] shareUrl 里没有解析出分享 ID：' + shareUrl)

  let state = loadState(stateFile)
  state.autoEnabled = raw.autoEnabled === undefined ? state.autoEnabled !== false : raw.autoEnabled !== false
  state.autoHour = clampHour(raw.autoHour === undefined ? state.autoHour : raw.autoHour, 1)
  state.repairHour = clampHour(raw.repairHour === undefined ? state.repairHour : raw.repairHour, 2)
  state.repairDay = clampWeekday(raw.repairDay === undefined ? state.repairDay : raw.repairDay, 6)

  migrateState()
  ensureDefaultShare()

  /**
   * Older versions tracked one share in `state.share` (+ global baselineAt /
   * lastCheckAt). Move it into `state.shares` so any number of pasted links can
   * be tracked side by side.
   */
  function migrateState() {
    const legacy = state.share && typeof state.share === 'object' && state.share.shareId ? state.share : null
    if (legacy) {
      const sid = String(legacy.shareId)
      if (!state.shares[sid]) {
        state.shares[sid] = newShareRecord({
          shareId: sid,
          passCode: legacy.passCode || passCode,
          url: buildShareUrl(sid, legacy.passCode || passCode),
          addedAt: state.baselineAt || state.lastCheckAt || Date.now(),
        })
        Object.assign(state.shares[sid], {
          title: legacy.title || '',
          rootName: legacy.rootName || '',
          user: legacy.user || { userId: '', nickname: '' },
          passCodeToken: legacy.passCodeToken || '',
          order: Array.isArray(legacy.order) ? legacy.order : [],
          folderMeta: Array.isArray(legacy.folderMeta) ? legacy.folderMeta : [],
          folders: Array.isArray(legacy.folders) ? legacy.folders : [],
          files: Array.isArray(legacy.files) ? legacy.files : [],
          fetchedAt: Number(legacy.fetchedAt) || 0,
          baselineAt: Number(state.baselineAt) || 0,
          lastCheckAt: Number(state.lastCheckAt) || 0,
        })
      }
      delete state.share
      delete state.baselineAt
      for (const known of Object.values(state.files)) {
        if (known && typeof known === 'object' && !known.shareId) known.shareId = sid
      }
      state.activeShareId = state.shares[sid] ? sid : state.activeShareId
    }
    if (!state.activeShareId || !state.shares[state.activeShareId]) {
      state.activeShareId = Object.keys(state.shares)[0] || ''
    }
  }

  /** The share link from config stays tracked as the default share. */
  function ensureDefaultShare() {
    if (!parsed.shareId) return
    let record = state.shares[parsed.shareId]
    if (!record) {
      record = state.shares[parsed.shareId] = newShareRecord({
        shareId: parsed.shareId,
        passCode,
        url: buildShareUrl(parsed.shareId, passCode),
        addedAt: Date.now(),
      })
    } else {
      if (!record.url) record.url = buildShareUrl(record.shareId, record.passCode || passCode)
      if (!record.passCode) record.passCode = passCode
    }
    if (!state.activeShareId || !state.shares[state.activeShareId]) state.activeShareId = parsed.shareId
  }

  function activeShare() {
    return state.shares[state.activeShareId] || null
  }

  function allShares() {
    return Object.values(state.shares)
  }

  function fileLocation(fileId) {
    for (const share of allShares()) {
      const file = (share.files || []).find((item) => item.id === fileId)
      if (file) return { share, file }
    }
    return { share: null, file: null }
  }

  /** @type {Map<string, {phase:string, progress:number, bytes:number, total:number, error:string, startedAt:number}>} */
  const jobs = new Map()
  const pendingIds = new Set()
  let queueChain = Promise.resolve()
  let checking = null
  let autoRunning = false
  let timer = null

  function log(line, level = 'info') {
    const entry = { t: Date.now(), text: String(line), level }
    state.logs.push(entry)
    if (state.logs.length > LOG_CAP) state.logs = state.logs.slice(-LOG_CAP)
    if (level === 'error') console.warn('[xunlei-updater] ' + line)
    else console.log('[xunlei-updater] ' + line)
  }

  const client = createXunleiClient({
    dataDir,
    log: (line) => log(line, 'info'),
  })

  function saveState() {
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8')
      writeBrief()
    } catch (error) {
      console.warn('[xunlei-updater] 保存状态失败：' + messageOf(error))
    }
  }

  /**
   * Compact snapshot for the 2 AM AI repair task: what failed, where the leftover
   * staging directory is, whether today's 1 AM run happened, and recent errors.
   * Written next to state.json after every state save.
   */
  function writeBrief() {
    const now = Date.now()
    const ymd = localDateString(new Date(now))
    const failed = []
    let pendingNew = 0
    const stageRoot = path.join(downloadDir, '.xunlei_stage')
    const shareBriefs = []
    for (const share of allShares()) {
      const all = Array.isArray(share.files) ? share.files : []
      let sharePending = 0
      let shareFailed = 0
      for (const file of all) {
        const saved = state.files[file.id]
        if (!saved) continue
        if (saved.status === 'failed') {
          shareFailed += 1
          const stageDir = path.join(stageRoot, safeSegment(file.id))
          failed.push({
            id: file.id,
            name: file.name,
            folder: file.folder,
            path: file.path,
            size: Number(file.size) || 0,
            error: String(saved.error || ''),
            attempts: Number(saved.attempts) || 0,
            source: saved.source || '',
            shareId: share.shareId,
            shareTitle: share.title || share.rootName || '',
            stageDir,
            stageExists: fs.existsSync(stageDir),
          })
        } else if (saved.isNew && !saved.downloadedAt) {
          pendingNew += 1
          sharePending += 1
        }
      }
      shareBriefs.push({
        shareId: share.shareId,
        title: share.title || '',
        rootName: share.rootName || '',
        url: share.url || '',
        fileCount: all.length,
        pendingNew: sharePending,
        failed: shareFailed,
        baselineAt: Number(share.baselineAt) || 0,
        lastCheckAt: Number(share.lastCheckAt) || 0,
      })
    }
    const repair = state.lastRepairResult || null
    const autoRan = state.lastAutoDate === ymd || Boolean(repair && repair.checked)
    const recentErrors = (state.logs || [])
      .filter((entry) => entry.level === 'error')
      .slice(-10)
      .map((entry) => ({ at: entry.t, text: entry.text }))
    const brief = {
      at: now,
      date: ymd,
      autoEnabled: state.autoEnabled !== false,
      autoHour: state.autoHour,
      repairHour: state.repairHour,
      repairDay: state.repairDay,
      autoRanToday: autoRan,
      lastAutoDate: state.lastAutoDate || '',
      lastAutoResult: state.lastAutoResult || null,
      lastRepairDate: state.lastRepairDate || '',
      lastRepairResult: repair,
      needsRepair: failed.length > 0 || pendingNew > 0 || Boolean(repair && repair.error),
      failedCount: failed.length,
      failed,
      pendingNew,
      recentErrors,
      shares: shareBriefs,
      downloadDir,
      dataDir,
      stageRoot,
    }
    try {
      fs.writeFileSync(briefFile, JSON.stringify(brief, null, 2), 'utf8')
    } catch {
      /* ignore */
    }
  }

  function pickMeta(file, shareId) {
    const meta = {
      name: file.name,
      path: file.path,
      folder: file.folder,
      size: Number(file.size) || 0,
      mtime: String(file.mtime || ''),
    }
    if (shareId) meta.shareId = shareId
    return meta
  }

  function newIdsOf(shareId) {
    const share = shareId ? state.shares[shareId] : activeShare()
    if (!share || !Array.isArray(share.files)) return []
    return share.files
      .filter((file) => {
        const known = state.files[file.id]
        return known && known.isNew && !known.downloadedAt
      })
      .map((file) => file.id)
  }

  /** New files across every tracked share (used by auto tasks and the prompt). */
  function newIdsAll() {
    const ids = []
    for (const share of allShares()) ids.push(...newIdsOf(share.shareId))
    return ids
  }

  /**
   * Files in a share that still need work: anything not marked done, or flagged
   * as new. Used right after a link is pasted ("自动下载" the whole share).
   */
  function pendingIdsToDownload(share) {
    if (!share || !Array.isArray(share.files)) return []
    return share.files
      .filter((file) => {
        const known = state.files[file.id]
        return known && (known.status !== 'done' || known.isNew)
      })
      .map((file) => file.id)
  }

  /**
   * Files the uploader deleted and later re-added ("补档") come back with a NEW
   * file id while folder/name/size stay the same. Without this lookup the new
   * id would look like a brand-new file and the panel would show a file that
   * was already downloaded as 新文件/未下载 again. Done entries that are no
   * longer in the share list are kept as anchors for exactly this case.
   */
  function staleDoneAnchors(currentIds, shareId) {
    const anchors = []
    for (const [id, known] of Object.entries(state.files)) {
      if (!known || typeof known !== 'object' || currentIds.has(id)) continue
      if (known.status !== 'done') continue
      if (known.shareId && shareId && known.shareId !== shareId) continue
      anchors.push({ id, known })
    }
    return anchors
  }

  /**
   * A file that was already downloaded from ANOTHER tracked share (same path
   * and byte size) is the same content — e.g. a matching folder re-shared via
   * a new link. Do not download it again; keep the other share's entry intact.
   */
  function takeCrossShareAnchor(file, shareId, currentIds) {
    const key = String(file.path || '')
    const size = Number(file.size || 0)
    if (!key || !size) return null
    const candidates = []
    for (const [id, known] of Object.entries(state.files)) {
      if (!known || typeof known !== 'object' || currentIds.has(id)) continue
      if (known.status !== 'done') continue
      if (!known.shareId || known.shareId === shareId) continue
      if (String(known.path || '') !== key || Number(known.size) !== size) continue
      candidates.push({ id, known })
    }
    if (candidates.length === 0) return null
    candidates.sort((a, b) => (Number(b.known.downloadedAt) || 0) - (Number(a.known.downloadedAt) || 0))
    return candidates[0]
  }

  /**
   * Pick a stale done entry that is the same logical file as `file` (same
   * path and same byte size). Consumed anchors are removed from the state so
   * they do not linger after the state moves to the new id.
   */
  function takeReuploadAnchor(file, anchors) {
    const key = String(file.path || '')
    const size = Number(file.size || 0)
    const samePath = anchors.filter(
      (item) => state.files[item.id] === item.known && String(item.known.path || '') === key,
    )
    const sameSize = samePath.filter((item) => Number(item.known.size) === size)
    if (sameSize.length === 0) {
      const old = samePath.length > 0 ? Number(samePath[0].known.size) || 0 : 0
      return { anchor: null, sizeChanged: samePath.length > 0, oldSize: old }
    }
    sameSize.sort((a, b) => (Number(b.known.downloadedAt) || 0) - (Number(a.known.downloadedAt) || 0))
    const chosen = sameSize[0]
    for (const item of sameSize) delete state.files[item.id]
    return { anchor: chosen, sizeChanged: false, oldSize: 0 }
  }

  /**
   * Second chance for a re-upload that was also renamed: a stale done entry in
   * the same date folder with the exact same byte size is the same content
   * (same-folder files are the 原画/差分 pairs with distinct sizes).
   */
  function takeRenamedAnchor(file, anchors) {
    const folder = String(file.folder || '')
    const size = Number(file.size || 0)
    const key = String(file.path || '')
    if (!size) return null
    const candidates = anchors.filter(
      (item) =>
        state.files[item.id] === item.known &&
        String(item.known.path || '') !== key &&
        String(item.known.folder || '') === folder &&
        Number(item.known.size) === size,
    )
    if (candidates.length === 0) return null
    candidates.sort((a, b) => (Number(b.known.downloadedAt) || 0) - (Number(a.known.downloadedAt) || 0))
    const chosen = candidates[0]
    for (const item of candidates) delete state.files[item.id]
    return chosen
  }

  function inheritDone(file, chosen, now, previous, shareId) {
    return {
      ...(previous || {}),
      ...pickMeta(file, shareId),
      status: 'done',
      isNew: false,
      downloadedAt: Number(chosen.known.downloadedAt) || now,
      outputs: Array.isArray(chosen.known.outputs) ? chosen.known.outputs : [],
      error: '',
      attempts: Number(chosen.known.attempts) || 0,
      source: chosen.known.source || 'manual',
      seenAt: now,
      inheritedFrom: chosen.id,
      inheritedAt: now,
    }
  }

  async function doCheck(shareId, options = {}) {
    const share = shareId ? state.shares[shareId] : activeShare()
    if (!share || !share.shareId) throw new Error('没有可检查的分享：请先粘贴一个迅雷分享链接')
    let list
    try {
      list = await client.listShare(share.shareId, share.passCode || '')
    } catch (error) {
      log('检查更新失败：' + messageOf(error), 'error')
      throw error
    }
    const now = Date.now()
    const downloadAll = Boolean(options.downloadAll)
    const markBaseline = !share.baselineAt && !downloadAll
    Object.assign(share, {
      passCode: list.passCode || share.passCode || '',
      url: share.url || buildShareUrl(share.shareId, list.passCode || share.passCode || ''),
      title: list.title || share.title || '',
      rootName: list.rootName || share.rootName || '',
      user: list.user || share.user,
      passCodeToken: list.passCodeToken || share.passCodeToken || '',
      order: list.order || [],
      folderMeta: list.folderMeta || [],
      folders: list.folders || [],
      files: list.files || [],
      fetchedAt: now,
      lastCheckAt: now,
    })
    state.lastCheckAt = now
    const currentIds = new Set(list.files.map((file) => file.id))
    const anchors = markBaseline ? [] : staleDoneAnchors(currentIds, share.shareId)
    const inherit = (file, chosen, previous, label) => {
      state.files[file.id] = inheritDone(file, chosen, now, previous, share.shareId)
      log(`${label}：${file.path || file.name} 沿用已下载记录（旧 ID ${chosen.id} → 新 ID ${file.id}）`)
    }
    const findAnchor = (file) => {
      if (markBaseline) return { anchor: null, renamed: false, sizeChanged: false, oldSize: 0, cross: false }
      const direct = takeReuploadAnchor(file, anchors)
      if (direct.anchor) return { anchor: direct.anchor, renamed: false, sizeChanged: false, oldSize: 0, cross: false }
      const renamed = takeRenamedAnchor(file, anchors)
      if (renamed) return { anchor: renamed, renamed: true, sizeChanged: false, oldSize: 0, cross: false }
      const cross = takeCrossShareAnchor(file, share.shareId, currentIds)
      if (cross) return { anchor: cross, renamed: false, sizeChanged: false, oldSize: 0, cross: true }
      return { anchor: null, renamed: false, sizeChanged: direct.sizeChanged, oldSize: direct.oldSize, cross: false }
    }
    for (const file of list.files) {
      const known = state.files[file.id]
      if (!known) {
        if (markBaseline) {
          // Baseline files already exist in the share before we started
          // tracking: count them as already handled so only future additions
          // are downloaded automatically.
          state.files[file.id] = {
            ...pickMeta(file, share.shareId),
            status: 'done',
            isNew: false,
            downloadedAt: now,
            outputs: [],
            error: '',
            source: 'baseline',
            seenAt: now,
          }
        } else {
          const pick = findAnchor(file)
          if (pick.anchor) {
            const label = pick.cross
              ? '已下载过（其他分享）'
              : pick.renamed
                ? '补档识别（改名、大小相同）'
                : '补档识别（重新上传）'
            inherit(file, pick.anchor, undefined, label)
          } else {
            if (pick.sizeChanged) {
              log(`同名文件大小变化（${pick.oldSize} → ${Number(file.size) || 0}）：${file.path || file.name} 按新文件处理`)
            }
            state.files[file.id] = { ...pickMeta(file, share.shareId), status: 'pending', isNew: true, seenAt: now }
          }
        }
      } else {
        Object.assign(known, pickMeta(file, share.shareId))
        if (known.status !== 'done') {
          // Heal state that was already marked new before this fix existed:
          // a stale done anchor proves the content was downloaded before.
          const pick = findAnchor(file)
          if (pick.anchor) {
            const label = pick.cross
              ? '已下载过（其他分享），已恢复为已下载'
              : pick.renamed
                ? '补档识别（改名、大小相同），已恢复为已下载'
                : '补档识别，已恢复为已下载'
            inherit(file, pick.anchor, known, label)
          }
        }
      }
    }
    if (markBaseline) {
      share.baselineAt = now
      log(`首次检查完成：已把现有 ${list.files.length} 个文件记为基线并标为已下载（之后新增的文件才算更新）`)
    } else if (!share.baselineAt) {
      // First check of a pasted share: everything is queued for download, and
      // from now on unknown ids count as new files.
      share.baselineAt = now
    }
    saveState()
    return { list, newIds: newIdsOf(share.shareId) }
  }

  const checkingShares = new Map()

  function checkShare(shareId, options = {}) {
    const key = shareId || (activeShare() ? activeShare().shareId : '')
    if (!key) return Promise.reject(new Error('没有可检查的分享：请先粘贴一个迅雷分享链接'))
    const existing = checkingShares.get(key)
    if (existing && !options.downloadAll) return existing
    const running = doCheck(key, options).finally(() => {
      if (checkingShares.get(key) === running) checkingShares.delete(key)
    })
    checkingShares.set(key, running)
    return running
  }

  /**
   * Check every tracked share. A failure in one share is logged and reported in
   * `errors`; the remaining shares still get checked.
   */
  async function checkAll() {
    const results = []
    const errors = []
    for (const share of allShares()) {
      try {
        const result = await checkShare(share.shareId)
        results.push({ shareId: share.shareId, list: result.list, newIds: result.newIds })
      } catch (error) {
        const message = messageOf(error)
        errors.push({ shareId: share.shareId, message })
        results.push({ shareId: share.shareId, error: message, newIds: [] })
      }
    }
    return { results, errors, newIds: newIdsAll() }
  }

  /**
   * `check()` with no argument checks all tracked shares (used by auto tasks
   * and the 检查更新 button); `check(shareId)` checks a single share.
   */
  function check(shareId, options) {
    if (shareId) return checkShare(shareId, options)
    return checkAll()
  }

  function findLocalArchive(meta) {
    const candidates = [
      path.join(downloadDir, safeSegment(meta.folder || '未分组'), safeName(meta.name)),
      path.join(downloadDir, safeName(meta.name)),
    ]
    const segments = String(meta.path || '')
      .split('/')
      .filter(Boolean)
      .map(safeSegment)
    if (segments.length > 1) candidates.push(path.join(downloadDir, ...segments))
    for (const candidate of candidates) {
      try {
        const stat = fs.statSync(candidate)
        if (stat.isFile() && stat.size > 0 && (meta.size === 0 || stat.size === meta.size)) return candidate
      } catch {
        /* not found */
      }
    }
    return ''
  }

  /**
   * True when a stage directory still holds files worth retrying (kept after a
   * failed unpack: the outer zip, a carved inner archive, or partially
   * extracted files). Empty directories, the unpack log and partial download
   * chunks (*.partN) do not count.
   */
  function stageHasReusableFiles(dir) {
    const stack = [dir]
    while (stack.length > 0) {
      const current = stack.pop()
      let entries
      try {
        entries = fs.readdirSync(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          stack.push(path.join(current, entry.name))
          continue
        }
        if (!entry.isFile()) continue
        if (entry.name === '.xunlei-unpack.log' || /\.part\d+$/.test(entry.name)) continue
        return true
      }
    }
    return false
  }

  async function processFile(fileId, source) {
    const located = fileLocation(fileId)
    const saved = state.files[fileId] || null
    const share = located.share || (saved && saved.shareId && state.shares[saved.shareId]) || activeShare()
    const meta = located.file || saved || null
    const job = { phase: 'queued', progress: 0, bytes: 0, total: meta ? Number(meta.size) || 0 : 0, error: '', startedAt: Date.now() }
    jobs.set(fileId, job)
    const stageRoot = path.join(downloadDir, '.xunlei_stage')
    const stageDir = path.join(stageRoot, safeSegment(fileId))
    const groupDir = path.join(downloadDir, safeSegment((meta && meta.folder) || '未分组'))
    let stageArchive = ''
    let usedLocal = ''
    let cloudId = ''
    let movedLocal = false
    const attemptNo = (Number((state.files[fileId] || {}).attempts) || 0) + 1
    try {
      if (!meta) throw new Error('找不到该文件')
      if (!share) throw new Error('找不到该文件所属的分享')
      if (!share.passCodeToken) await checkShare(share.shareId)
      if (!share.passCodeToken) throw new Error('分享信息已失效，无法转存：请重新检查更新')
      stageArchive = path.join(stageDir, safeName(meta.name))
      job.total = Number(meta.size) || 0
      // A failed earlier attempt can leave either the downloaded zip or the
      // already-carved inner archive in the stage directory (the outer zip is
      // deleted once it unpacked successfully). Reuse the whole stage on retry
      // instead of downloading it again; ignore leftover partial download
      // chunks (*.partN) from an interrupted download.
      let reuseStage = false
      try {
        const stat = fs.statSync(stageArchive)
        reuseStage = stat.isFile() && stat.size > 0 && (Number(meta.size) === 0 || stat.size === Number(meta.size))
      } catch {
        reuseStage = false
      }
      if (!reuseStage) {
        reuseStage = stageHasReusableFiles(stageDir)
      }
      if (!reuseStage) fs.rmSync(stageDir, { recursive: true, force: true })
      fs.mkdirSync(stageDir, { recursive: true })

      const local = reuseStage ? '' : findLocalArchive(meta)
      if (reuseStage) {
        job.bytes = Number(meta.size) || 0
        job.progress = 1
        log(`复用上次保留的中间文件（跳过下载）：${meta.name}`)
      } else if (local) {
        usedLocal = local
        movedLocal = true
        try {
          fs.renameSync(local, stageArchive)
        } catch {
          fs.copyFileSync(local, stageArchive)
          fs.unlinkSync(local)
        }
        log(`使用本地已有的压缩包（跳过下载）：${meta.name}`)
        job.progress = 1
        job.bytes = Number(meta.size) || 0
      } else {
        job.phase = 'restoring'
        let map
        try {
          map = await client.restoreFile(share.shareId, share.passCodeToken, [fileId])
        } catch (error) {
          log('转存失败，刷新分享信息后重试一次：' + messageOf(error), 'error')
          await checkShare(share.shareId)
          map = await client.restoreFile(share.shareId, share.passCodeToken, [fileId])
        }
        cloudId = map[fileId] || ''
        if (!cloudId) throw new Error('迅雷转存后没有返回云盘文件 ID')
        job.phase = 'downloading'
        const link = await client.getDownloadLink(cloudId)
        const result = await client.download(link, stageArchive, meta.size, (bytes, total) => {
          job.bytes = bytes
          job.total = total || Number(meta.size) || 0
          job.progress = job.total ? Math.min(1, bytes / job.total) : 0
        })
        job.bytes = result.bytes
        job.progress = 1
        log(`下载完成：${meta.name}（${(result.bytes / 1048576).toFixed(1)} MB，${result.seconds.toFixed(1)} 秒）`)
      }

      job.phase = 'extracting'
      await unpackStage(stageDir, { log: (line) => log(line, 'info') })
      const moved = moveOutputs(stageDir, groupDir, { log: (line) => log(line, 'info') })
      const duplicates = Array.isArray(moved.duplicates) ? moved.duplicates : []
      const outputs = [
        ...moved.outputs,
        ...moved.skipped,
        ...duplicates.map((item) => `${item.name}（与 ${item.duplicateOf} 内容相同，已删除重复）`),
      ]
      if (outputs.length === 0) throw new Error('解压后没有可移入下载目录的文件')
      try {
        fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      } catch {
        /* ignore */
      }
      state.files[fileId] = {
        ...(state.files[fileId] || {}),
        ...pickMeta(meta, share.shareId),
        status: 'done',
        downloadedAt: Date.now(),
        outputs,
        isNew: false,
        error: '',
        attempts: attemptNo,
        source: source || 'manual',
      }
      job.phase = 'done'
      job.error = ''
      log(`已处理：${meta.name} → ${groupDir}（${outputs.join('、')}）`, 'success')
      saveState()
    } catch (error) {
      const message = messageOf(error)
      job.phase = 'error'
      job.error = message
      if (meta) {
        state.files[fileId] = {
          ...(state.files[fileId] || {}),
          ...pickMeta(meta, share ? share.shareId : ''),
          status: 'failed',
          error: message,
          attempts: attemptNo,
          downloadedAt: 0,
          source: source || 'manual',
        }
      }
      if (movedLocal && stageArchive && usedLocal) {
        try {
          if (fs.existsSync(stageArchive)) {
            fs.mkdirSync(path.dirname(usedLocal), { recursive: true })
            fs.renameSync(stageArchive, usedLocal)
          }
        } catch {
          /* ignore */
        }
      } else if (fs.existsSync(stageDir)) {
        log(`中间文件保留在：${stageDir}`, 'error')
      }
      log(`处理失败：${(meta && meta.name) || fileId}：${message}`, 'error')
      saveState()
    } finally {
      jobs.set(fileId, job)
      if (cloudId) {
        try {
          await client.deleteCloudFiles([cloudId])
        } catch (error) {
          log('清理云盘转存副本失败：' + messageOf(error), 'error')
        }
      }
    }
  }

  function enqueue(ids, source) {
    const added = []
    for (const id of ids) {
      if (!id || pendingIds.has(id)) continue
      pendingIds.add(id)
      added.push(id)
      queueChain = queueChain
        .then(async () => {
          try {
            await processFile(id, source)
          } catch (error) {
            log('任务异常：' + messageOf(error), 'error')
          } finally {
            pendingIds.delete(id)
          }
        })
        .catch(() => {})
    }
    return added
  }

  async function runAuto() {
    if (!state.autoEnabled) return
    if (pendingIds.size > 0) return
    const ymd = localDateString(new Date())
    state.lastAutoDate = ymd
    log(`自动检测开始（每天 ${state.autoHour}:00）`)
    saveState()
    try {
      const result = await check()
      const ids = result.newIds
      let errorText = ''
      for (const item of result.errors || []) {
        const target = state.shares[item.shareId]
        const name = (target && (target.title || target.rootName || target.shareId)) || item.shareId
        errorText += (errorText ? '；' : '') + name + '：' + item.message
      }
      if (ids.length === 0) {
        state.lastAutoResult = { at: Date.now(), found: 0, downloaded: 0, failed: 0, done: true, error: errorText }
        if (errorText) log('自动检测失败：' + errorText, 'error')
        else log('自动检测：没有新文件')
        saveState()
        return
      }
      log(`自动检测：发现 ${ids.length} 个新文件，开始下载并解压`)
      state.lastAutoResult = { at: Date.now(), found: ids.length, downloaded: 0, failed: 0, done: false }
      saveState()
      enqueue(ids, 'auto')
      await queueChain
      const states = ids.map((id) => state.files[id]).filter(Boolean)
      state.lastAutoResult = {
        at: Date.now(),
        found: ids.length,
        downloaded: states.filter((item) => item.status === 'done').length,
        failed: states.filter((item) => item.status === 'failed').length,
        done: true,
        error: errorText,
      }
      saveState()
    } catch (error) {
      state.lastAutoResult = { at: Date.now(), found: 0, downloaded: 0, failed: 0, done: true, error: messageOf(error) }
      log('自动检测失败：' + messageOf(error), 'error')
      saveState()
    }
  }

  /**
   * Weekly repair pass (Saturday 2 AM by default): if the 1 AM check did not
   * run or failed, do a catch-up check; then retry every file that is still
   * marked failed (and any new files that are still pending). Runs only while
   * DSH is running.
   */
  async function runRepair(reason = 'timer') {
    if (reason === 'timer' && !state.autoEnabled) return
    if (pendingIds.size > 0) return
    const now = new Date()
    const ymd = localDateString(now)
    state.lastRepairDate = ymd
    const repair = {
      at: Date.now(),
      reason,
      checked: false,
      found: 0,
      retried: 0,
      fixed: 0,
      failed: 0,
      done: false,
      error: '',
    }
    state.lastRepairResult = repair
    log(
      `自动修复开始${
        reason === 'timer'
          ? `（每${weekdayLabel(state.repairDay)} ${String(state.repairHour).padStart(2, '0')}:00）`
          : '（' + reason + '）'
      }`,
    )
    saveState()
    try {
      let checkError = ''
      let newIds = []
      const autoMissed = state.lastAutoDate !== ymd
      const autoErrored = Boolean(state.lastAutoResult && state.lastAutoResult.error)
      if (autoMissed || autoErrored) {
        try {
          const result = await check()
          newIds = result.newIds
          repair.checked = true
          repair.found = newIds.length
          const shareError = (result.errors || []).map((item) => item.message).join('；')
          if (shareError) throw new Error(shareError)
          log(autoMissed ? '自动修复：今天 1 点的自动检测没跑成，已补做一次检查' : '自动修复：1 点自动检测报错，已重新检查')
        } catch (error) {
          checkError = messageOf(error)
          log('自动修复：检查更新失败：' + checkError, 'error')
        }
      }
      const failedIds = Object.keys(state.files).filter((id) => {
        const known = state.files[id]
        if (!known || known.status !== 'failed') return false
        return Boolean(fileLocation(id).file)
      })
      const ids = [...new Set([...newIds, ...failedIds])]
      if (ids.length > 0) {
        log(`自动修复：重试 ${ids.length} 个待处理/失败文件`)
        enqueue(ids, 'repair')
        await queueChain
        const states = ids.map((id) => state.files[id]).filter(Boolean)
        repair.retried = ids.length
        repair.fixed = states.filter((item) => item.status === 'done').length
        repair.failed = states.filter((item) => item.status === 'failed').length
        log(`自动修复结束：重试 ${ids.length} 个，成功 ${repair.fixed} 个，仍失败 ${repair.failed} 个`)
      } else if (!checkError) {
        log('自动修复：没有需要修复的失败项')
      }
      repair.error = checkError || (repair.failed > 0 ? `${repair.failed} 个文件仍失败` : '')
      repair.done = true
      state.lastRepairResult = { ...repair }
      saveState()
    } catch (error) {
      repair.error = messageOf(error)
      repair.done = true
      state.lastRepairResult = { ...repair }
      log('自动修复失败：' + messageOf(error), 'error')
      saveState()
    }
  }

  async function autoTick() {
    if (autoRunning) return
    const now = new Date()
    // A repair request file (written by the 2 AM AI repair task or the manual
    // retry button) asks for a check + retry pass regardless of the clock.
    if (fs.existsSync(repairRequestFile)) {
      let request = {}
      try {
        request = JSON.parse(fs.readFileSync(repairRequestFile, 'utf8')) || {}
      } catch {
        request = {}
      }
      try {
        fs.unlinkSync(repairRequestFile)
      } catch {
        /* ignore */
      }
      autoRunning = true
      try {
        if (pendingIds.size > 0) await queueChain
        log('收到修复请求：' + (typeof request.reason === 'string' && request.reason ? request.reason : '未注明原因'))
        await runRepair('request')
      } finally {
        autoRunning = false
      }
      return
    }
    if (!state.autoEnabled) return
    const ymd = localDateString(now)
    if (now.getHours() === state.autoHour && state.lastAutoDate !== ymd && pendingIds.size === 0) {
      autoRunning = true
      try {
        await runAuto()
      } finally {
        autoRunning = false
      }
    }
    if (
      now.getDay() === state.repairDay &&
      now.getHours() === state.repairHour &&
      state.lastRepairDate !== ymd &&
      pendingIds.size === 0
    ) {
      autoRunning = true
      try {
        await runRepair('timer')
      } finally {
        autoRunning = false
      }
    }
  }

  function snapshot() {
    const share = activeShare()
    const shareBriefs = []
    let failedTotal = 0
    for (const item of allShares()) {
      const filesOfShare = Array.isArray(item.files) ? item.files : []
      let failedOfShare = 0
      for (const file of filesOfShare) {
        const known = state.files[file.id]
        if (known && known.status === 'failed') failedOfShare += 1
      }
      failedTotal += failedOfShare
      shareBriefs.push({
        shareId: item.shareId,
        title: item.title || '',
        rootName: item.rootName || '',
        url: item.url || '',
        passCode: item.passCode || '',
        user: item.user || { userId: '', nickname: '' },
        fileCount: filesOfShare.length,
        newCount: newIdsOf(item.shareId).length,
        failedCount: failedOfShare,
        active: item.shareId === state.activeShareId,
        addedAt: Number(item.addedAt) || 0,
        baselineAt: Number(item.baselineAt) || 0,
        lastCheckAt: Number(item.lastCheckAt) || 0,
      })
    }
    const files = (share && Array.isArray(share.files) ? share.files : []).map((file) => {
      const saved = state.files[file.id] || {}
      const job = jobs.get(file.id) || null
      let status = 'pending'
      if (job) {
        status = job.phase === 'done' ? 'done' : job.phase === 'error' ? 'failed' : job.phase
      } else if (saved.status) {
        status = saved.status
      }
      return {
        id: file.id,
        name: file.name,
        path: file.path,
        folder: file.folder,
        folderIndex: file.folderIndex || 0,
        size: Number(file.size) || 0,
        mtime: String(file.mtime || ''),
        isArchive: /\.(zip|rar|7z)$/i.test(file.name) || /\.(?:zip|rar|7z)\.\d{3}$/i.test(file.name),
        isNew: Boolean(saved.isNew && !saved.downloadedAt),
        status,
        phase: job ? job.phase : '',
        progress: job ? Number(job.progress) || 0 : saved.status === 'done' ? 1 : 0,
        bytes: job ? Number(job.bytes) || 0 : 0,
        total: job ? Number(job.total) || Number(file.size) || 0 : Number(file.size) || 0,
        downloadedAt: Number(saved.downloadedAt) || 0,
        outputs: Array.isArray(saved.outputs) ? saved.outputs : [],
        error: (job && job.phase === 'error' ? job.error : '') || saved.error || '',
      }
    })
    const allNewIds = newIdsAll()
    const byId = new Map()
    for (const item of allShares()) {
      for (const file of item.files || []) byId.set(file.id, file)
    }
    const activeNewCount = share ? newIdsOf(share.shareId).length : 0
    return {
      ok: true,
      configured: Boolean(client.ready),
      share: share
        ? {
            shareId: share.shareId,
            passCode: share.passCode || '',
            title: share.title || '',
            rootName: share.rootName || '',
            user: share.user || { userId: '', nickname: '' },
            url: share.url || buildShareUrl(share.shareId, share.passCode || ''),
          }
        : null,
      shares: shareBriefs,
      folderMeta: share && Array.isArray(share.folderMeta) ? share.folderMeta : [],
      files,
      newIds: allNewIds,
      newTotal: allNewIds.length,
      activeNewCount,
      newFiles: allNewIds.map((id) => {
        const file = byId.get(id)
        return {
          id,
          name: file ? file.name : id,
          folder: file ? file.folder : '',
          shareId: file ? (state.files[id] || {}).shareId || '' : '',
        }
      }),
      lastCheckAt: share ? Number(share.lastCheckAt) || 0 : Number(state.lastCheckAt) || 0,
      baselineAt: share ? Number(share.baselineAt) || 0 : 0,
      auto: {
        enabled: state.autoEnabled !== false,
        hour: state.autoHour,
        repairHour: state.repairHour,
        repairDay: state.repairDay,
        lastAutoDate: state.lastAutoDate || '',
        lastAutoResult: state.lastAutoResult || null,
        lastRepairDate: state.lastRepairDate || '',
        lastRepairResult: state.lastRepairResult || null,
      },
      downloadDir,
      dataDir,
      busy: pendingIds.size > 0,
      pending: pendingIds.size,
      failedTotal,
      creds: { ready: Boolean(client.ready), file: client.credsFile },
      logs: (state.logs || []).slice(-40),
      now: Date.now(),
    }
  }

  /**
   * Heartbeat file for the standalone runner: while the DSH plugin is alive
   * it refreshes this file every 30 s, so `standalone/run.mjs` can skip its own
   * 1 AM run instead of doing the same work twice.
   */
  function touchHeartbeat() {
    try {
      fs.writeFileSync(heartbeatFile, JSON.stringify({ at: Date.now(), pid: process.pid }), 'utf8')
    } catch {
      /* ignore */
    }
  }

  function start() {
    touchHeartbeat()
    timer = setInterval(() => {
      touchHeartbeat()
      void autoTick()
    }, 30_000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      if (timer) clearInterval(timer)
      timer = null
    }
  }

  function enqueueOne(id, source) {
    return enqueue([id], source)
  }

  function setAuto(enabled) {
    state.autoEnabled = Boolean(enabled)
    saveState()
    return state.autoEnabled
  }

  /**
   * Mark files as downloaded without downloading them (e.g. the user already
   * grabbed them on the phone). With no `ids`, every file currently in the
   * share is marked; with an array, only those files are marked. Afterwards
   * only genuinely new files are treated as updates.
   */
  function markSeen(ids) {
    const share = activeShare()
    if (!share || !Array.isArray(share.files)) return 0
    const wanted = Array.isArray(ids) ? new Set(ids.map((id) => text(id)).filter(Boolean)) : null
    let marked = 0
    const labels = []
    const now = Date.now()
    for (const file of share.files) {
      if (wanted && !wanted.has(file.id)) continue
      if (pendingIds.has(file.id)) continue
      const known = state.files[file.id] || {}
      if (known.status === 'done' && !known.isNew) continue
      state.files[file.id] = {
        ...known,
        ...pickMeta(file, share.shareId),
        status: 'done',
        isNew: false,
        downloadedAt: known.downloadedAt || now,
        outputs: Array.isArray(known.outputs) ? known.outputs : [],
        error: '',
        source: known.source || 'manual',
        markedSeenAt: now,
      }
      marked++
      labels.push(file.path || file.name)
    }
    if (wanted) {
      if (marked > 0) {
        log(`已标记为已下载：${labels.slice(0, 3).join('、')}${labels.length > 3 ? ` 等 ${marked} 个文件` : ''}（之后只下载新增文件）`)
      }
    } else {
      log(`已把 ${marked} 个文件标记为已下载（之后只下载新增文件）`)
    }
    saveState()
    return marked
  }

  /**
   * Track a pasted share link and download everything in it right away.
   * The input may be a bare URL or a whole share message ("链接：… 提取码：…").
   */
  async function addShare(input) {
    const parsedInput = parseShareUrl(input)
    if (!parsedInput.shareId) {
      const error = new Error('无法识别迅雷分享链接：请粘贴包含 pan.xunlei.com/s/… 的链接或整段分享文字')
      error.code = 'bad-request'
      throw error
    }
    if (!client.ready) {
      const error = new Error('未找到迅雷账号凭据：请先在迅雷客户端登录，或把凭据文件放到 ' + client.credsFile)
      error.code = 'bad-request'
      throw error
    }
    let record = state.shares[parsedInput.shareId]
    const fresh = !record
    if (!record) {
      record = state.shares[parsedInput.shareId] = newShareRecord({
        shareId: parsedInput.shareId,
        passCode: parsedInput.passCode || '',
        url: parsedInput.url || buildShareUrl(parsedInput.shareId, parsedInput.passCode || ''),
        addedAt: Date.now(),
      })
    } else {
      if (parsedInput.passCode) record.passCode = parsedInput.passCode
      if (parsedInput.url) record.url = parsedInput.url
    }
    // A share we have never listed before has no baseline: every file in it is
    // queued. An already tracked share only queues files that are not done yet.
    const downloadAll = !record.baselineAt && fresh
    try {
      await checkShare(record.shareId, { downloadAll })
    } catch (error) {
      if (fresh) delete state.shares[record.shareId]
      const message = messageOf(error)
      const needsCode = /提取码|pass.?code|expired|not_found|失效|不存在/i.test(message)
      if (needsCode) {
        const wrapped = new Error(
          /提取码|pass.?code/i.test(message)
            ? '这个分享需要提取码（或提取码不对）：请把提取码一起粘贴进来，例如「链接：… 提取码：abcd」'
            : '分享链接无效或已失效：' + message,
        )
        wrapped.code = 'bad-request'
        log('解析分享失败：' + messageOf(wrapped), 'error')
        throw wrapped
      }
      throw error
    }
    state.activeShareId = record.shareId
    const ids = pendingIdsToDownload(record)
    const label = record.title || record.rootName || record.shareId
    log(`已添加分享「${label}」：共 ${(record.files || []).length} 个文件${ids.length > 0 ? `，开始自动下载 ${ids.length} 个` : ''}`)
    if (ids.length > 0) enqueue(ids, 'manual')
    saveState()
    return {
      shareId: record.shareId,
      title: record.title || '',
      rootName: record.rootName || '',
      fileCount: (record.files || []).length,
      queued: ids.length,
      added: fresh,
    }
  }

  function setActiveShare(shareId) {
    const id = text(shareId)
    if (!id || !state.shares[id]) {
      const error = new Error('没有这个分享：' + id)
      error.code = 'bad-request'
      throw error
    }
    state.activeShareId = id
    saveState()
    return true
  }

  /** Stop tracking a share; already downloaded files on disk are kept. */
  function removeShare(shareId) {
    const id = text(shareId)
    if (!id || !state.shares[id]) {
      const error = new Error('没有这个分享：' + id)
      error.code = 'bad-request'
      throw error
    }
    const label = state.shares[id].title || state.shares[id].rootName || id
    delete state.shares[id]
    for (const [fileId, known] of Object.entries(state.files)) {
      if (known && known.shareId === id) delete state.files[fileId]
    }
    if (state.activeShareId === id) state.activeShareId = Object.keys(state.shares)[0] || ''
    log(`已移除分享「${label}」：不再检测它的更新（已下载的文件保留）`)
    saveState()
    return true
  }

  function requestRepair(reason = 'manual') {
    try {
      fs.writeFileSync(repairRequestFile, JSON.stringify({ reason, at: Date.now() }), 'utf8')
      return true
    } catch {
      return false
    }
  }

  return {
    start,
    check,
    snapshot,
    runAuto,
    runRepair,
    downloadOne: enqueueOne,
    downloadNew: (source) => enqueue(newIdsAll(), source || 'manual'),
    setAuto,
    markSeen,
    addShare,
    setActiveShare,
    removeShare,
    requestRepair,
    repairNow: () => requestRepair('manual'),
    newIdsOf,
    newIdsAll,
    _brief: writeBrief,
    _state: () => state,
    _client: client,
    _heartbeatFile: heartbeatFile,
  }
}

/* ------------------------------------------------------------------ state */

function freshState() {
  return {
    shares: {},
    activeShareId: '',
    files: {},
    baselineAt: 0,
    lastCheckAt: 0,
    lastAutoDate: '',
    lastAutoResult: null,
    autoEnabled: true,
    autoHour: 1,
    repairHour: 2,
    repairDay: 6,
    lastRepairDate: '',
    lastRepairResult: null,
    share: null,
    logs: [],
  }
}

function loadState(stateFile) {
  try {
    // Strip a UTF-8 BOM in case the file was edited by an editor that adds one.
    const data = JSON.parse(fs.readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, ''))
    if (!data || typeof data !== 'object') return freshState()
    return {
      ...freshState(),
      ...data,
      shares: data.shares && typeof data.shares === 'object' ? data.shares : {},
      activeShareId: typeof data.activeShareId === 'string' ? data.activeShareId : '',
      files: data.files && typeof data.files === 'object' ? data.files : {},
      logs: Array.isArray(data.logs) ? data.logs : [],
    }
  } catch {
    return freshState()
  }
}

/* ------------------------------------------------------------------ routes */

async function handle(ctx, store, req, res, peer) {
  try {
    const url = new URL(req.url || '/', 'http://localhost')
    const route = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) || '/' : url.pathname
    if (rejectUntrusted(ctx, req, res, peer)) return
    const method = (req.method || 'GET').toUpperCase()

    if (route === '/state') {
      if (method !== 'GET') return methodNotAllowed(res, ['GET'])
      return sendJson(res, 200, store.snapshot())
    }
    if (route === '/check') {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      const body = await readJsonBody(req)
      const shareId = text(body.shareId)
      if (shareId) await store.check(shareId)
      else await store.check()
      return sendJson(res, 200, store.snapshot())
    }
    if (route === '/share') {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      const body = await readJsonBody(req)
      const input = text(body.url) || text(body.link) || text(body.text)
      if (!input) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少分享链接（url）' } })
      const added = await store.addShare(input)
      return sendJson(res, 200, { ...store.snapshot(), added })
    }
    if (route === '/share/select') {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      const body = await readJsonBody(req)
      store.setActiveShare(body.shareId)
      return sendJson(res, 200, store.snapshot())
    }
    if (route === '/share/remove') {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      const body = await readJsonBody(req)
      store.removeShare(body.shareId)
      return sendJson(res, 200, store.snapshot())
    }
    if (route === '/download') {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      const body = await readJsonBody(req)
      const id = text(body.id)
      if (!id) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少文件 id' } })
      const snapshot = store.snapshot()
      if (!snapshot.files.some((file) => file.id === id)) {
        return sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '文件不在当前分享列表中' } })
      }
      store.downloadOne(id, 'manual')
      return sendJson(res, 200, store.snapshot())
    }
    if (route === '/download-new') {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      store.downloadNew('manual')
      return sendJson(res, 200, store.snapshot())
    }
    if (route === '/auto') {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      const body = await readJsonBody(req)
      if (typeof body.enabled !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'enabled 需为布尔值' } })
      }
      store.setAuto(body.enabled)
      return sendJson(res, 200, store.snapshot())
    }
    if (route === '/repair') {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      store.repairNow()
      return sendJson(res, 200, store.snapshot())
    }
    if (route === '/seen') {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      const body = await readJsonBody(req)
      const id = text(body.id)
      if (id) {
        const snapshot = store.snapshot()
        if (!snapshot.files.some((file) => file.id === id)) {
          return sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '文件不在当前分享列表中' } })
        }
        store.markSeen([id])
      } else {
        store.markSeen(null)
      }
      return sendJson(res, 200, store.snapshot())
    }
    return sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '未知接口：' + route } })
  } catch (error) {
    const message = messageOf(error)
    const status = error && error.auth ? 401 : error && error.code === 'bad-request' ? 400 : 502
    if (!res.headersSent) sendJson(res, status, { ok: false, error: { code: error && error.code ? error.code : 'error', message } })
    else {
      try {
        res.end()
      } catch {
        /* ignore */
      }
    }
  }
}

/* ------------------------------------------------------------------ helpers */

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function clampHour(value, fallback = 1) {
  const hour = Number(value)
  return Number.isFinite(hour) && hour >= 0 && hour <= 23 ? Math.floor(hour) : fallback
}

/** 0 = Sunday … 6 = Saturday; defaults to Saturday. */
function clampWeekday(value, fallback = 6) {
  const day = Number(value)
  return Number.isInteger(day) && day >= 0 && day <= 6 ? day : fallback
}

function weekdayLabel(day) {
  return `周${['日', '一', '二', '三', '四', '五', '六'][clampWeekday(day)]}`
}

function localDateString(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Replace characters that Windows forbids in file names, keeping Chinese and spaces. */
function safeName(name) {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .trim()
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'unnamed'
}

function safeSegment(segment) {
  return safeName(String(segment || '').replace(/[\\/:*?"<>|]/g, '_'))
}

function homeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function resolveDataDir(config) {
  const wanted = text(config && config.dataDir) || text(process.env.XLU_DATA_DIR)
  if (wanted) return path.resolve(wanted)
  return path.join(homeDir(), 'xunlei-updater')
}

function resolveDownloadDir(config, dataDir) {
  const wanted = text(config && config.downloadDir) || text(process.env.XLU_DOWNLOAD_DIR)
  if (wanted) return path.resolve(wanted)
  return path.join(dataDir, '下载')
}

function rejectUntrusted(ctx, req, res, peer) {
  // The WebServer admits the request before calling this handler (route auth is
  // `required`), and hands the admitted Peer to the handler. Trust that first;
  // the connection checks below keep older DSH releases working.
  if (peer !== undefined && peer !== null) return false
  const connection =
    (ctx && (ctx.connection || (typeof ctx.get === 'function' ? ctx.get('connection') : null))) || null
  const requestRejection =
    connection && typeof connection.requestRejection === 'function' ? connection.requestRejection.bind(connection) : null
  let rejection
  if (requestRejection) {
    try {
      rejection = requestRejection(req)
    } catch (error) {
      console.warn('[xunlei-updater] 信任栅栏判定异常:', messageOf(error))
      sendJson(res, 403, { ok: false, error: { code: 'untrusted', message: '请求来源无法判定，已拒绝' } })
      return true
    }
  } else if (connection && typeof connection.admit === 'function') {
    try {
      const admission = connection.admit(req)
      if (!admission || typeof admission !== 'object' || (!admission.peer && !admission.rejection)) {
        sendJson(res, 401, { ok: false, error: { code: 'untrusted', message: '请求来源无法判定，已拒绝' } })
        return true
      }
      rejection = admission.rejection
    } catch (error) {
      console.warn('[xunlei-updater] 信任栅栏判定异常:', messageOf(error))
      sendJson(res, 403, { ok: false, error: { code: 'untrusted', message: '请求来源无法判定，已拒绝' } })
      return true
    }
  } else {
    sendJson(res, 401, { ok: false, error: { code: 'untrusted', message: '浏览器信任栅栏不可用，已拒绝请求' } })
    return true
  }
  if (rejection === undefined) return false
  sendJson(res, rejection, { ok: false, error: { code: 'untrusted', message: '未登录或请求来源不受信任' } })
  if (typeof req.resume === 'function') req.resume()
  return true
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('请求体不是合法的 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

function methodNotAllowed(res, allowed) {
  res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: allowed.join(', ') })
  res.end(JSON.stringify({ ok: false, error: { code: 'method-not-allowed', message: `只支持 ${allowed.join(' / ')}` } }))
}
