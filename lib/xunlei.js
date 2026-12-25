/**
 * Xunlei pan API client for the dsh-xunlei-updater plugin.
 *
 * Uses the pan.xunlei.com web client (Xqp0...) credentials stored in
 * <dataDir>/creds.json. Share listing works anonymously with a captcha token,
 * while restore / file detail / cloud cleanup need the user's Bearer token.
 * The download link lives on the Xunlei CDN; using the http:// scheme is
 * ~1000x faster than https:// in this environment, so links are downgraded
 * before the ranged download starts.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const API_BASE = 'https://api-pan.xunlei.com/drive/v1'
export const CAPTCHA_API = 'https://xluser-ssl.xunlei.com/v1/shield/captcha/init'
export const AUTH_API = 'https://xluser-ssl.xunlei.com/v1/auth/token'

const CLIENT_ID = 'Xqp0kJBXWhwaTpB6'
const CLIENT_VERSION = '1.92.89'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
// Optional fixed device id. When empty (the public default), the first run
// generates a random one and keeps it in <dataDir>/device-id.txt (or use the
// "deviceId" field in creds.json / XLU_DEVICE_ID).
const DEFAULT_DEVICE_ID = ''

const SALTS = [
  'q1FLg',
  'OECaw0higFYs7qCdOWvMEe',
  '1UQvF/CWht+RATnmBnyakvJFHL1jaAb8MRYvdVHQLZ',
  'OV+xWBsbnAehPNmDEUnjcVT',
  'bbuvyCYHdJwBOtJ8Cdeg',
  '9ROgxnyRfQInpATpkchBTZW',
  'vXA2EpRk8',
  'oEd',
  'QCBQwX/',
  'P5NlYzyVtGjJUI/dIzi+SOL+mf0Wl17',
  '7GRbxu7OmpasI841c66J',
  'PEVQN9w+A4wRbGoX',
  'CJ3yz0fu1kqhPDOyL438W',
  'tD75Q',
]

const md5 = (value) => crypto.createHash('md5').update(value, 'utf8').digest('hex')

export function captchaSign(ts, deviceId) {
  let current = CLIENT_ID + CLIENT_VERSION + 'pan.xunlei.com' + deviceId + ts
  for (const salt of SALTS) current = md5(current + salt)
  return '1.' + current
}

export function parseShareUrl(input) {
  const text = String(input || '').trim()
  const idMatch =
    text.match(/pan\.xunlei\.com\/s\/([A-Za-z0-9_-]+)/i) ||
    text.match(/xunlei\.com\/s\/([A-Za-z0-9_-]+)/i) ||
    text.match(/^([A-Za-z0-9_-]{12,})$/)
  const shareId = idMatch ? idMatch[1] : ''
  // Accept a bare URL, or the whole share message ("链接：… 提取码：abcd").
  const pwdMatch =
    text.match(/[?&]pwd=([A-Za-z0-9]+)/) ||
    text.match(/(?:提取码|访问码|密码|口令)\s*[:：=]?\s*([A-Za-z0-9]{3,12})/)
  const passCode = pwdMatch ? pwdMatch[1] : ''
  return {
    shareId,
    passCode,
    url: shareId ? `https://pan.xunlei.com/s/${shareId}${passCode ? `?pwd=${passCode}` : ''}` : '',
  }
}

export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

async function request(url, options = {}, timeoutMs = 25_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function jsonRequest(url, options = {}, timeoutMs = 25_000) {
  const response = await request(url, options, timeoutMs)
  const raw = await response.text()
  let data = null
  try {
    data = raw ? JSON.parse(raw) : null
  } catch {
    data = { _raw: raw.slice(0, 400) }
  }
  return { status: response.status, data: data || {}, raw }
}

function unwrap(data) {
  if (data && data.data && typeof data.data === 'object' && !data.files && !data.task_id && !data.restore_status) {
    return data.data
  }
  return data || {}
}

function pickField(data, names) {
  const payload = unwrap(data || {})
  const containers = [payload, payload.params, payload.task, payload.file_info, payload.fileInfo, payload.info, payload.share_info]
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue
    for (const name of names) {
      if (container[name] !== undefined && container[name] !== null && container[name] !== '') return container[name]
    }
  }
  return ''
}

function firstId(value) {
  if (!value) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.length ? firstId(value[0]) : ''
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) {
      const id = firstId(value[key])
      if (id) return id
    }
  }
  return ''
}

function parseTraceMap(data, rootIds) {
  const map = {}
  const raw = pickField(data, ['trace_file_ids', 'restore_file_ids'])
  let source = raw
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source)
    } catch {
      source = null
    }
  }
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    for (const key of Object.keys(source)) {
      const value = firstId(source[key])
      if (value) map[key] = value
    }
  }
  const direct = firstId(pickField(data, ['file_id', 'restore_file_id']))
  if (direct && rootIds.length === 1 && !map[rootIds[0]]) map[rootIds[0]] = direct
  return map
}

function statusOf(data) {
  return String(pickField(data, ['restore_status', 'phase_type', 'task_status', 'status', 'phase']) || '').toUpperCase()
}

const isDoneStatus = (value) => /RESTORE_COMPLETE|PHASE_TYPE_COMPLETE|COMPLETE/.test(value)
const isErrorStatus = (value) => /RESTORE_ERROR|PHASE_TYPE_ERROR|ERROR|FAILED/.test(value)

function authError(message) {
  const error = new Error(message)
  error.auth = true
  return error
}

/**
 * @param {{ dataDir: string, deviceId?: string, log?: (line: string) => void }} options
 */
export function createXunleiClient(options) {
  const dataDir = path.resolve(options.dataDir)
  const credsFile = path.join(dataDir, 'creds.json')
  const log = typeof options.log === 'function' ? options.log : () => {}
  let deviceId = String(options.deviceId || process.env.XLU_DEVICE_ID || '').trim() || DEFAULT_DEVICE_ID
  let creds = null
  let captchaToken = ''
  let captchaAt = 0
  let refreshing = null

  fs.mkdirSync(dataDir, { recursive: true })
  try {
    const saved = JSON.parse(fs.readFileSync(credsFile, 'utf8'))
    if (saved && typeof saved === 'object') {
      if (typeof saved.deviceId === 'string' && saved.deviceId.trim()) deviceId = saved.deviceId.trim()
      if (typeof saved.access_token === 'string' && saved.access_token) creds = saved
    }
  } catch {
    /* no creds yet */
  }

  // A captcha signature is bound to the device id, so keep one stable value per
  // data directory even before the first login (creds.json may not carry one).
  if (!deviceId) {
    const deviceFile = path.join(dataDir, 'device-id.txt')
    try {
      const savedId = fs.readFileSync(deviceFile, 'utf8').trim()
      if (savedId) deviceId = savedId
    } catch {
      /* first run */
    }
    if (!deviceId) {
      deviceId = crypto.randomBytes(16).toString('hex')
      try {
        fs.writeFileSync(deviceFile, deviceId + '\n', 'utf8')
      } catch (error) {
        log('保存设备 ID 失败：' + messageOf(error))
      }
    }
  }

  function persistCreds() {
    try {
      fs.writeFileSync(
        credsFile,
        JSON.stringify({ ...creds, deviceId, updated: new Date().toISOString() }, null, 2),
        'utf8',
      )
    } catch (error) {
      log('保存凭据失败：' + messageOf(error))
    }
  }

  function credentialsUsable() {
    return Boolean(creds && creds.access_token && creds.refresh_token)
  }

  async function refreshToken(force) {
    if (!credentialsUsable()) throw authError('还没有迅雷网盘登录凭据，请先完成初始化（creds.json）')
    const expiresAt = Date.parse(creds.expires_at || '') || 0
    if (!force && expiresAt > Date.now() + 10 * 60 * 1000) return creds.access_token
    if (refreshing) return refreshing
    refreshing = (async () => {
      const result = await jsonRequest(AUTH_API, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': UA,
          'X-Client-Id': CLIENT_ID,
          'X-Client-Version': CLIENT_VERSION,
          Origin: 'https://pan.xunlei.com',
          Referer: 'https://pan.xunlei.com/',
        },
        body: JSON.stringify({
          client_id: CLIENT_ID,
          grant_type: 'refresh_token',
          refresh_token: creds.refresh_token,
        }),
      })
      if (result.status !== 200 || !result.data || !result.data.access_token) {
        const description = (result.data && (result.data.error_description || result.data.error || result.data.message)) || `HTTP ${result.status}`
        throw authError('迅雷登录已失效，刷新令牌失败：' + description)
      }
      const expiresIn = Number(result.data.expires_in) || 43_200
      creds = {
        access_token: result.data.access_token,
        refresh_token: result.data.refresh_token || creds.refresh_token,
        expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
        user_id: String(result.data.user_id || result.data.sub || creds.user_id || ''),
        updated: new Date().toISOString(),
      }
      persistCreds()
      log('已刷新迅雷访问令牌')
      return creds.access_token
    })()
    try {
      return await refreshing
    } finally {
      refreshing = null
    }
  }

  async function newCaptcha(action) {
    const ts = String(Date.now())
    const result = await jsonRequest(
      CAPTCHA_API,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': UA,
          'X-Client-Id': CLIENT_ID,
          'X-Client-Version': CLIENT_VERSION,
          'X-Device-Id': deviceId,
        },
        body: JSON.stringify({
          client_id: CLIENT_ID,
          action: action || 'get:/drive/v1/share',
          device_id: deviceId,
          meta: {
            username: '',
            phone_number: '',
            email: '',
            package_name: 'pan.xunlei.com',
            client_version: CLIENT_VERSION,
            captcha_sign: captchaSign(ts, deviceId),
            timestamp: ts,
            user_id: '0',
          },
        }),
      },
      15_000,
    )
    const token = result.data && result.data.captcha_token
    if (result.status !== 200 || !token) {
      const description = (result.data && (result.data.error_description || result.data.error)) || `HTTP ${result.status}`
      throw new Error('获取迅雷验证码令牌失败：' + description)
    }
    captchaToken = token
    captchaAt = Date.now()
    return token
  }

  async function ensureCaptcha(force, action) {
    // Captcha tokens are short-lived (minutes) and may be invalidated by the
    // server at any time, so only reuse one for a short window.
    if (!captchaToken || force || Date.now() - captchaAt > 90_000) return newCaptcha(action)
    return captchaToken
  }

  async function api(pathname, init = {}) {
    const method = init.method || 'GET'
    const action = `${method.toLowerCase()}:${pathname.split('?')[0]}`
    let token = await ensureCaptcha(!captchaToken, action)
    let access = await refreshToken(false)
    const baseHeaders = {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': UA,
      'X-Client-Id': CLIENT_ID,
      'X-Client-Version': CLIENT_VERSION,
      'X-Device-Id': deviceId,
      Referer: 'https://pan.xunlei.com/',
      'X-Captcha-Token': token,
      Authorization: 'Bearer ' + access,
    }
    let response = await jsonRequest(API_BASE + pathname, {
      method,
      headers: {
        ...baseHeaders,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers || {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    })
    // A cached captcha token can expire or be rejected (400 captcha_invalid /
    // "验证码无效"); get a fresh one and retry a couple of times. A 401 means
    // the login token needs refreshing as well.
    let attempts = 0
    while (response.status >= 400 && attempts < 3) {
      const data = response.data || {}
      const captchaProblem =
        data.error_code === 9 ||
        data.error === 'captcha_invalid' ||
        String(data.error_description || '').includes('验证码')
      if (response.status === 401) {
        token = await newCaptcha(action)
        access = await refreshToken(true)
      } else if (captchaProblem) {
        log('验证码已失效，自动刷新验证码后重试')
        token = await newCaptcha(action)
      } else {
        break
      }
      attempts++
      response = await jsonRequest(API_BASE + pathname, {
        method,
        headers: {
          ...baseHeaders,
          'X-Captcha-Token': token,
          Authorization: 'Bearer ' + access,
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers || {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      })
    }
    if (response.status >= 400) {
      const data = response.data || {}
      const description =
        data.error_description || data.error || data.message || (typeof data._raw === 'string' ? data._raw : '') || `HTTP ${response.status}`
      throw new Error(`迅雷接口 ${pathname} 失败（${response.status}）：${description}`)
    }
    return response.data
  }

  async function listShare(shareId, passCode) {
    const query = new URLSearchParams({
      share_id: shareId,
      limit: '100',
      space: '',
      thumbnail_size: 'SIZE_MEDIUM',
      scene: 'NORMAL',
      pass_code: passCode || '',
    })
    const first = await api('/share?' + query.toString())
    const root = unwrap(first)
    let passCodeToken = String(root.pass_code_token || '')
    const title = String(root.title || '')
    const userInfo = root.user_info || {}
    let rootFiles = Array.isArray(root.files) ? root.files : []
    let next = String(root.next_page_token || '')
    for (let guard = 0; next && guard < 10; guard++) {
      const more = await api('/share?' + query.toString() + '&page_token=' + encodeURIComponent(next))
      const page = unwrap(more)
      if (Array.isArray(page.files)) rootFiles = rootFiles.concat(page.files)
      if (page.pass_code_token) passCodeToken = String(page.pass_code_token)
      next = String(page.next_page_token || '')
    }
    if (!passCodeToken) throw new Error('分享链接需要提取码或已失效')
    const wrapFolder =
      rootFiles.length === 1 && (rootFiles[0].kind === 'drive#folder' || rootFiles[0].kind === 'folder') ? rootFiles[0] : null
    const folders = []
    const files = []
    const seen = new Set()
    let firstError = null

    async function detail(parentId, pageToken) {
      const params = new URLSearchParams({
        share_id: shareId,
        limit: '100',
        space: '',
        thumbnail_size: 'SIZE_MEDIUM',
        scene: 'NORMAL',
        parent_id: parentId,
      })
      params.set('pass_code_token', passCodeToken)
      if (pageToken) params.set('page_token', pageToken)
      const data = await api('/share/detail?' + params.toString())
      const page = unwrap(data)
      if (page.pass_code_token) passCodeToken = String(page.pass_code_token)
      return page
    }

    async function readFolder(folderId) {
      const collected = []
      let token = ''
      for (let guard = 0; guard < 30; guard++) {
        const page = await detail(folderId, token)
        for (const item of page.files || []) collected.push(item)
        token = String(page.next_page_token || '')
        if (!token) break
      }
      return collected
    }

    function recordFile(item, parentPath, folder) {
      const name = String(item.name || '')
      const path = parentPath ? `${parentPath}/${name}` : name
      if (seen.has(item.id)) return
      seen.add(item.id)
      files.push({
        id: String(item.id),
        kind: 'file',
        name,
        size: Number(item.size) || 0,
        mtime: String(item.modified_time || item.mtime || ''),
        iconLink: String(item.icon_link || ''),
        parentId: String(item.parent_id || ''),
        parentPath,
        path,
        folder,
      })
    }

    const topEntries = wrapFolder ? await readFolder(String(wrapFolder.id)) : rootFiles
    const order = []
    const queue = []
    for (const item of topEntries) {
      const kind = item.kind === 'drive#folder' || item.kind === 'folder' ? 'folder' : 'file'
      const name = String(item.name || '')
      if (kind === 'folder') {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        order.push(name)
        folders.push({ id: String(item.id), name, path: name, folder: name, parentPath: '' })
        queue.push({ id: String(item.id), path: name, folder: name })
      } else {
        if (!order.includes('根目录')) order.push('根目录')
        recordFile(item, '', '根目录')
      }
    }

    let activeWorkers = 0
    let idleResolve = null
    const checkIdle = () => {
      if (activeWorkers === 0 && queue.length === 0 && idleResolve) {
        const resolve = idleResolve
        idleResolve = null
        resolve()
      }
    }
    const processFolder = async (task) => {
      const children = await readFolder(task.id)
      for (const item of children) {
        const kind = item.kind === 'drive#folder' || item.kind === 'folder' ? 'folder' : 'file'
        const name = String(item.name || '')
        const itemPath = `${task.path}/${name}`
        if (kind === 'folder') {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          folders.push({ id: String(item.id), name, path: itemPath, folder: task.folder, parentPath: task.path })
          queue.push({ id: String(item.id), path: itemPath, folder: task.folder })
        } else {
          recordFile(item, task.path, task.folder)
        }
      }
    }
    const pump = () => {
      while (activeWorkers < 6 && queue.length) {
        const task = queue.shift()
        activeWorkers++
        processFolder(task)
          .catch((error) => {
            firstError = firstError || error
            log(`读取子目录失败：${task.path}：${messageOf(error)}`)
          })
          .finally(() => {
            activeWorkers--
            pump()
            checkIdle()
          })
      }
      checkIdle()
    }
    await new Promise((resolve) => {
      idleResolve = resolve
      pump()
    })

    if (files.length === 0 && firstError) throw firstError
    // Top-level packages (date folders) in share order, for stable grouping in the UI.
    const folderNames = order.filter((name) => files.some((item) => item.folder === name))
    folderNames.forEach((name, index) => {
      for (const item of files) if (item.folder === name) item.folderIndex = index
    })
    files.sort((a, b) => a.folderIndex - b.folderIndex)
    order.length = 0
    order.push(...folderNames)
    const folderMeta = order.map((name) => {
      const children = files.filter((item) => item.folder === name)
      return {
        name,
        fileCount: children.length,
        totalSize: children.reduce((sum, item) => sum + item.size, 0),
        newest: children.reduce((max, item) => (item.mtime > max ? item.mtime : max), ''),
        latest: children[0] ? children[0].name : '',
      }
    })
    return {
      shareId,
      passCode: passCode || '',
      passCodeToken,
      title,
      user: { userId: String(userInfo.user_id || ''), nickname: String(userInfo.nickname || '') },
      rootName: wrapFolder ? String(wrapFolder.name || '') : '',
      order,
      folderMeta,
      folders,
      files,
    }
  }

  async function restoreFile(shareId, passCodeToken, fileIds) {
    const ids = Array.isArray(fileIds) ? fileIds : [fileIds]
    const data = await api('/share/restore', {
      method: 'POST',
      body: {
        parent_id: '',
        share_id: shareId,
        pass_code_token: passCodeToken,
        ancestor_ids: [],
        file_ids: ids,
        specify_parent_id: true,
      },
    })
    let map = parseTraceMap(data, ids)
    const done = (value) => /RESTORE_COMPLETE|PHASE_TYPE_COMPLETE|COMPLETE/.test(value)
    const failed = (value) => /RESTORE_ERROR|PHASE_TYPE_ERROR|ERROR|FAILED/.test(value)
    let status = statusOf(data)
    const taskId = String(pickField(data, ['restore_task_id', 'task_id', 'id']) || '')
    if (!(done(status) && ids.every((id) => map[id])) && taskId) {
      for (let i = 0; i < 90; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        const polled = await api('/tasks/' + encodeURIComponent(taskId))
        status = statusOf(polled)
        const nextMap = parseTraceMap(polled, ids)
        map = { ...map, ...nextMap }
        if (status && done(status)) break
        if (status && failed(status)) throw new Error('迅雷转存任务失败：' + status)
      }
    }
    if (!done(status) && !ids.every((id) => map[id])) {
      throw new Error('迅雷转存未完成：' + (status || '未知状态'))
    }
    return map
  }

  async function getDownloadLink(cloudFileId) {
    let data = await api('/files/' + encodeURIComponent(cloudFileId))
    let payload = unwrap(data)
    let link = String(payload.web_content_link || '')
    if (!link && payload.links && typeof payload.links === 'object') {
      const links = payload.links
      const candidate =
        (links['application/octet-stream'] && links['application/octet-stream'].url) ||
        (links.download && (links.download.url || links.download)) ||
        links.url ||
        ''
      link = String(candidate || '')
    }
    if (!link) {
      data = await api('/files/' + encodeURIComponent(cloudFileId) + '?space=&usage=CONSUME')
      payload = unwrap(data)
      link = String(payload.web_content_link || '')
    }
    if (!link) throw new Error('云盘文件没有可用的下载链接')
    return link
  }

  async function deleteCloudFiles(ids) {
    const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean)
    for (const id of list) {
      try {
        await api('/files:batchDelete', { method: 'POST', body: { ids: [id], space: '' } })
      } catch (error) {
        log('清理云盘转存副本失败（batchDelete）：' + messageOf(error))
        try {
          await api('/files/' + encodeURIComponent(id), { method: 'DELETE' })
        } catch (inner) {
          log('清理云盘转存副本失败（DELETE）：' + messageOf(inner))
        }
      }
    }
  }

  /**
   * Ranged HTTP download of a Xunlei CDN link. Returns { bytes, seconds }.
   * @param {(bytes:number, total:number) => void} [onProgress]
   */
  async function download(link, destPath, expectedSize, onProgress) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true })
    const total = Number(expectedSize) || 0
    const url = link.replace(/^https:\/\//i, 'http://')
    const parts = []
    const started = Date.now()
    const report = () => {
      if (typeof onProgress !== 'function') return
      let done = 0
      for (const part of parts) {
        try {
          done += fs.statSync(part.path).size
        } catch {
          /* not created yet */
        }
      }
      onProgress(total ? Math.min(done, total) : done, total || done)
    }
    const count = total > 0 ? Math.max(1, Math.min(8, Math.ceil(total / (2 * 1024 * 1024)))) : 1
    let lastReport = 0
    const tick = () => {
      const now = Date.now()
      if (now - lastReport > 250) {
        lastReport = now
        report()
      }
    }
    const chunks = []
    for (let i = 0; i < count; i++) {
      const start = total > 0 ? i * Math.ceil(total / count) : 0
      if (total > 0 && start >= total) break
      const end = total > 0 ? Math.min(total, (i + 1) * Math.ceil(total / count)) - 1 : undefined
      const part = {
        index: i,
        start,
        end,
        path: `${destPath}.part${i}`,
      }
      parts.push(part)
      chunks.push(
        (async () => {
          let lastError = null
          for (let attempt = 1; attempt <= 6; attempt++) {
            try {
              const response = await request(url, {
                headers: {
                  'User-Agent': UA,
                  Referer: 'https://pan.xunlei.com/',
                  ...(end !== undefined ? { Range: `bytes=${start}-${end}` } : {}),
                },
              })
              if (response.status === 503 || response.status === 429 || response.status >= 500) {
                await response.arrayBuffer().catch(() => {})
                throw new Error(`HTTP ${response.status}`)
              }
              if (total > 0 && response.status !== 206) {
                await response.arrayBuffer().catch(() => {})
                throw new Error(`HTTP ${response.status}（期望 206）`)
              }
              const handle = fs.createWriteStream(part.path)
              let written = 0
              for await (const chunk of response.body) {
                written += chunk.length
                if (!handle.write(chunk)) await new Promise((resolve) => handle.once('drain', resolve))
                tick()
              }
              await new Promise((resolve, reject) => handle.end((error) => (error ? reject(error) : resolve())))
              if (end !== undefined && written !== end - start + 1) {
                throw new Error(`分片 ${i} 大小不符：${written} != ${end - start + 1}`)
              }
              return written
            } catch (error) {
              lastError = error
              if (attempt < 6) await new Promise((resolve) => setTimeout(resolve, 1200 * attempt))
            }
          }
          throw new Error(`下载分片 ${i} 失败：${messageOf(lastError)}`)
        })(),
      )
    }
    const counts = await Promise.all(chunks)
    const bytes = counts.reduce((sum, value) => sum + value, 0)
    if (total > 0 && bytes !== total) throw new Error(`下载大小不符：${bytes} != ${total}`)
    const output = fs.createWriteStream(destPath)
    for (const part of parts) {
      const buffer = fs.readFileSync(part.path)
      if (!output.write(buffer)) await new Promise((resolve) => output.once('drain', resolve))
      try {
        fs.unlinkSync(part.path)
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve, reject) => output.end((error) => (error ? reject(error) : resolve())))
    report()
    return { bytes, seconds: (Date.now() - started) / 1000 }
  }

  return {
    get deviceId() {
      return deviceId
    },
    get ready() {
      return credentialsUsable()
    },
    credsFile,
    listShare,
    restoreFile,
    getDownloadLink,
    deleteCloudFiles,
    download,
    refreshToken,
    verify: async () => {
      await refreshToken(false)
      return true
    },
  }
}
