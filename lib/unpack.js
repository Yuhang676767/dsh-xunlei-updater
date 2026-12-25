/**
 * Recursive archive unpacking for the content shared in the Xunlei share.
 *
 * The share packages arrive in a few layered shapes:
 *   - a plain .zip (possibly GBK file names) containing the real video,
 *   - a .zip containing a PNG with an appended RAR5 archive ("图种"),
 *   - a .zip containing split .7z.001/.002 volumes and a txt with the password.
 * This module unpacks all of those shapes inside one staging directory and
 * reports which non-archive files remain.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const BSDTAR = 'C:\\Windows\\System32\\tar.exe'
export const SEVENZR = path.join(pluginRoot, 'tools', '7zr.exe')
/** Full 7-Zip (7z.exe + 7z.dll). Handles RAR5/AES-encrypted archives, which bsdtar cannot. */
export const SEVENZ_EXE = path.join(pluginRoot, 'tools', '7z', '7z.exe')

const RAR4 = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00])
const RAR5 = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])
const SEVENZ = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const IEND = Buffer.from('IEND', 'ascii')
const LOG_NAME = '.xunlei-unpack.log'
const MAX_DEPTH = 8

export class UnpackError extends Error {}

function md5File(filePath) {
  const hash = crypto.createHash('md5')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

function listFiles(dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) listFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function runTool(command, args, { logFile, timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    let errorFd = null
    if (logFile) {
      try {
        errorFd = fs.openSync(logFile, 'a')
      } catch {
        errorFd = null
      }
    }
    let child
    try {
      child = spawn(command, args, {
        stdio: ['ignore', errorFd === null ? 'ignore' : errorFd, errorFd === null ? 'ignore' : errorFd],
        windowsHide: true,
      })
    } catch (error) {
      if (errorFd !== null) fs.closeSync(errorFd)
      reject(new UnpackError(`无法启动 ${path.basename(command)}：${error.message}`))
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      if (errorFd !== null) fs.closeSync(errorFd)
      reject(new UnpackError(`无法启动 ${path.basename(command)}：${error.message}`))
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      if (errorFd !== null) fs.closeSync(errorFd)
      resolve(code === null ? -1 : code)
    })
  })
}

function readLogTail(logFile, lines = 8) {
  try {
    const text = fs.readFileSync(logFile, 'utf8')
    return text.trim().split(/\r?\n/).slice(-lines).join(' | ')
  } catch {
    return ''
  }
}

function isArchiveName(name) {
  const lower = name.toLowerCase()
  if (lower.endsWith('.zip') || lower.endsWith('.rar') || lower.endsWith('.7z')) return true
  return /\.(zip|rar|7z)\.\d{3}$/.test(lower)
}

function isFirstVolume(name) {
  return /\.(zip|rar|7z)\.001$/i.test(name)
}

function archiveKind(filePath) {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.zip') || lower.endsWith('.zip.001')) return 'zip'
  if (lower.endsWith('.rar') || lower.endsWith('.rar.001')) return 'rar'
  if (lower.endsWith('.7z') || lower.endsWith('.7z.001')) return '7z'
  return 'unknown'
}

/** Detect the real archive format from the file magic (extensions can lie). */
function sniffKind(filePath) {
  let head
  try {
    const fd = fs.openSync(filePath, 'r')
    head = Buffer.alloc(8)
    const read = fs.readSync(fd, head, 0, 8, 0)
    fs.closeSync(fd)
    head = head.subarray(0, read)
  } catch {
    return ''
  }
  if (head.length >= 8 && head.subarray(0, 8).equals(RAR5)) return 'rar'
  if (head.length >= 7 && head.subarray(0, 7).equals(RAR4)) return 'rar'
  if (head.length >= 6 && head.subarray(0, 6).equals(SEVENZ)) return '7z'
  if (head.length >= 4 && head.subarray(0, 4).equals(ZIP)) return 'zip'
  return ''
}

function baseOfSplit(name) {
  const match = name.match(/^(.*)\.(\d{3})$/)
  return match ? match[1] : null
}

function deleteArchiveSet(filePath) {
  try {
    fs.unlinkSync(filePath)
  } catch {
    /* ignore */
  }
  const base = baseOfSplit(path.basename(filePath))
  if (!base) return
  const dir = path.dirname(filePath)
  for (const name of fs.readdirSync(dir)) {
    if (name === path.basename(filePath)) continue
    if (name.startsWith(base + '.') && /^\d{3}$/.test(name.slice(base.length + 1))) {
      try {
        fs.unlinkSync(path.join(dir, name))
      } catch {
        /* ignore */
      }
    }
  }
}

function findPasswords(stageDir) {
  const candidates = []
  for (const file of listFiles(stageDir)) {
    if (path.basename(file) === LOG_NAME) continue
    let content = ''
    try {
      const stat = fs.statSync(file)
      if (stat.size < 8192 && /\.(txt|md|nfo)$/i.test(file)) content = fs.readFileSync(file, 'utf8')
      else if (stat.size < 8192 && !/\.(zip|rar|7z|png|jpg|jpeg|webp|mp4|mkv|mov)$/i.test(file)) {
        content = fs.readFileSync(file, 'utf8')
      }
    } catch {
      /* ignore */
    }
    candidates.push({ name: path.basename(file), content })
  }
  const found = []
  for (const { name, content } of candidates) {
    // Content first: a filename like "分卷压缩，密：ql123.txt" would otherwise
    // capture "ql123.txt" as the password.
    for (const text of [content, name.replace(/\.[A-Za-z0-9]{1,5}$/, '')]) {
      if (!text) continue
      const match = text.match(/(?:密码|密|pass\s*word|解压码)\s*(?:是|为)?\s*[:：=]?\s*([A-Za-z0-9@#_\-+.]{2,40})/i)
      if (match && !found.includes(match[1])) found.push(match[1])
    }
  }
  return found
}

/**
 * Detect an archive appended to the tail of a non-archive file (PNG carrier etc.).
 * @returns {{ offset: number, kind: 'rar'|'7z'|'zip' } | null}
 */
function detectCarrier(filePath) {
  let stat
  try {
    stat = fs.statSync(filePath)
  } catch {
    return null
  }
  if (stat.size < 64) return null
  // Scan the whole file for an appended RAR/7z payload (skip the first 16
  // bytes). This covers PNG/JPEG/MP4 carriers of any size: the payload can be
  // far away from the tail (e.g. a PNG with an appended RAR5 video), so the
  // IEND-chunk heuristic is not reliable.
  const chunkSize = 1024 * 1024
  const buffer = Buffer.alloc(chunkSize)
  const sfd = fs.openSync(filePath, 'r')
  let position = 0
  try {
    while (position < stat.size) {
      const read = fs.readSync(sfd, buffer, 0, Math.min(chunkSize, stat.size - position), position)
      if (read <= 0) break
      const view = buffer.subarray(0, read)
      for (const [kind, signature] of [
        ['rar', RAR5],
        ['rar', RAR4],
        ['7z', SEVENZ],
        ['zip', ZIP],
      ]) {
        const at = view.indexOf(signature)
        if (at >= 0) {
          const offset = position + at
          if (offset >= 16) return { offset, kind }
        }
      }
      position += read
      if (position < stat.size) position -= 16 // overlap
    }
  } finally {
    fs.closeSync(sfd)
  }
  return null
}

function carveCarrier(filePath, offset, kind) {
  const ext = kind === '7z' ? '7z' : kind === 'zip' ? 'zip' : 'rar'
  const target = path.join(path.dirname(filePath), `__carved_${Date.now()}.${ext}`)
  const input = fs.createReadStream(filePath, { start: offset })
  const output = fs.createWriteStream(target)
  return new Promise((resolve, reject) => {
    input.on('error', reject)
    output.on('error', reject)
    output.on('finish', () => resolve(target))
    input.pipe(output)
  })
}

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.ts', '.m4v'])

/**
 * Some shares disguise videos as .doc/.png/.txt etc. (with a "改后缀" note).
 * Detect the real container from the file magic and fix the extension when the
 * current one is clearly not a video extension.
 */
function fixDisguisedExtension(stageDir, log) {
  for (const file of listFiles(stageDir)) {
    const name = path.basename(file)
    if (name === LOG_NAME) continue
    const ext = path.extname(name).toLowerCase()
    if (VIDEO_EXTS.has(ext)) continue
    let head
    try {
      const fd = fs.openSync(file, 'r')
      head = Buffer.alloc(16)
      const read = fs.readSync(fd, head, 0, 16, 0)
      fs.closeSync(fd)
      head = head.subarray(0, read)
    } catch {
      continue
    }
    if (head.length < 12) continue
    const ascii = (from, to) => head.toString('latin1', from, to)
    let targetExt = null
    if (ascii(4, 8) === 'ftyp') {
      const brand = ascii(8, 12)
      targetExt = brand === 'qt  ' ? '.mov' : '.mp4'
    } else if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
      targetExt = '.mkv'
    } else if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ') {
      targetExt = '.avi'
    } else if (ascii(0, 3) === 'FLV') {
      targetExt = '.flv'
    }
    if (!targetExt || targetExt === ext) continue
    const base = name.slice(0, name.length - ext.length)
    let nextName = base + targetExt
    let nextPath = path.join(stageDir, nextName)
    for (let index = 2; fs.existsSync(nextPath) && index < 100; index++) {
      nextName = `${base} (${index})${targetExt}`
      nextPath = path.join(stageDir, nextName)
    }
    try {
      fs.renameSync(file, nextPath)
      log(`识别出伪装后缀：${name} → ${nextName}`)
    } catch {
      /* ignore */
    }
  }
}

function extractResult(stageDir, archiveFile, kind, tools, logFile, passwords) {
  const attempts = []
  const withPassword = (build) => {
    const list = passwords && passwords.length > 0 ? passwords : ['']
    for (const password of list) attempts.push(build(password))
  }
  // 7-Zip (7z.exe) supports every format the share uses, including RAR5 with
  // AES-encrypted file data (bsdtar/libarchive fails with "Reading encrypted
  // data is not currently supported"). Prefer 7z; keep bsdtar as a fallback.
  const sevenzArgs = (password) => [
    'x',
    '-y',
    '-bd',
    '-sccUTF-8',
    '-o' + stageDir,
    ...(password ? ['-p' + password] : []),
    archiveFile,
  ]
  const tarArgs = (password) => ['-xf', archiveFile, '-C', stageDir, ...(password ? ['--passphrase', password] : [])]
  if (tools.sevenz) {
    // rar/7z/zip/unknown: try each candidate password (or no password) with 7-Zip first.
    withPassword((password) => ({ command: tools.sevenz, args: sevenzArgs(password) }))
  }
  if (kind === '7z') {
    // 7zr fallback for environments without the bundled 7-Zip.
    if (tools.sevenzr) {
      withPassword((password) => ({
        command: tools.sevenzr,
        args: ['x', '-y', '-o' + stageDir, ...(password ? ['-p' + password] : []), archiveFile],
      }))
    }
    attempts.push({ command: tools.bsdtar, args: tarArgs('') })
  } else if (kind === 'zip') {
    // bsdtar handles GBK file names in zip; an encrypted zip may need a passphrase.
    attempts.push({ command: tools.bsdtar, args: tarArgs('') })
    withPassword((password) => ({ command: tools.bsdtar, args: tarArgs(password) }))
  } else if (kind === 'rar') {
    // bsdtar can open unencrypted RARs but not encrypted RAR5 data.
    attempts.push({ command: tools.bsdtar, args: tarArgs('') })
    withPassword((password) => ({ command: tools.bsdtar, args: tarArgs(password) }))
  } else {
    // Unknown format: try both tools with every candidate password.
    attempts.push({ command: tools.bsdtar, args: tarArgs('') })
    withPassword((password) => ({ command: tools.bsdtar, args: tarArgs(password) }))
  }
  return (async () => {
    let lastCode = 0
    for (const attempt of attempts) {
      lastCode = await runTool(attempt.command, attempt.args, { logFile })
      if (lastCode === 0) return 0
    }
    return lastCode
  })()
}

/**
 * Unpack everything inside `stageDir` in place (recursively).
 * Successfully extracted archives and their carrier files are deleted.
 * @param {string} stageDir absolute staging directory
 * @param {{ log?: (line: string) => void }} [options]
 */
export async function unpackStage(stageDir, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  const logFile = path.join(stageDir, LOG_NAME)
  const tools = {
    bsdtar: options.bsdtar || BSDTAR,
    sevenz: options.sevenz || SEVENZ_EXE,
    sevenzr: options.sevenzr || SEVENZR,
  }
  if (!fs.existsSync(tools.bsdtar)) throw new UnpackError(`缺少 bsdtar：${tools.bsdtar}`)
  if (!fs.existsSync(tools.sevenz) && !fs.existsSync(tools.sevenzr)) {
    throw new UnpackError(`缺少 7-Zip：${tools.sevenz}`)
  }
  fs.mkdirSync(stageDir, { recursive: true })

  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const files = listFiles(stageDir).filter((file) => path.basename(file) !== LOG_NAME)
    let archive = null
    let carrier = null
    for (const file of files) {
      const name = path.basename(file)
      if (isArchiveName(name)) {
        // For split archives only the .001 volume is extractable.
        if (/\.\d{3}$/.test(name) && !isFirstVolume(name)) continue
        archive = file
        break
      }
      if (!/\.(zip|rar|7z)$/i.test(name)) {
        const detected = detectCarrier(file)
        if (detected) {
          carrier = { file, ...detected }
          break
        }
      }
    }
    if (archive) {
      const name = path.basename(archive)
      const kind = sniffKind(archive) || archiveKind(archive)
      log(`解压 ${name}`)
      const passwords = findPasswords(stageDir)
      let result
      try {
        result = await extractResult(stageDir, archive, kind, tools, logFile, passwords)
      } catch (error) {
        throw new UnpackError(`解压 ${name} 失败：${error.message}`)
      }
      if (result !== 0) {
        const tail = readLogTail(logFile)
        throw new UnpackError(`解压 ${name} 失败（退出码 ${result}）${tail ? '：' + tail : ''}`)
      }
      deleteArchiveSet(archive)
      continue
    }
    if (carrier) {
      const name = path.basename(carrier.file)
      log(`发现内嵌压缩包：${name}（偏移 ${carrier.offset}，${carrier.kind}）`)
      const carved = await carveCarrier(carrier.file, carrier.offset, carrier.kind)
      try {
        fs.unlinkSync(carrier.file)
      } catch {
        /* ignore */
      }
      if (!fs.existsSync(carved)) throw new UnpackError(`拆分内嵌压缩包失败：${name}`)
      continue
    }
    break
  }

  // Drop tiny helper txt files that only carried rename/password instructions.
  for (const file of listFiles(stageDir)) {
    if (path.basename(file) === LOG_NAME) continue
    if (!/\.(txt|md|nfo)$/i.test(file)) continue
    try {
      const stat = fs.statSync(file)
      if (stat.size > 8192) continue
      const text = fs.readFileSync(file, 'utf8')
      if (/改后缀|后缀|解压|密码|密\s*[:：]|分卷|pass\s*word|解压码/i.test(text) || /改后缀|密\s*[:：]|密码|分卷/.test(path.basename(file))) {
        fs.unlinkSync(file)
      }
    } catch {
      /* ignore */
    }
  }

  fixDisguisedExtension(stageDir, log)

  const remaining = listFiles(stageDir).filter((file) => path.basename(file) !== LOG_NAME)
  return remaining.map((file) => ({ path: file, name: path.basename(file), size: fs.statSync(file).size }))
}

/**
 * Move the unpacked files from `stageDir` into `groupDir` (flattened).
 *
 * Dedupe by CONTENT (size + md5), not only by name: a share may offer a
 * "差分" / "备份" / "原画" pair whose archives unpack to the same video. If a
 * staged file matches an existing file in `groupDir` (or an earlier file of
 * this batch) by size and md5, the newly unpacked copy is deleted and the
 * existing one is kept. Same-name-but-different-content files get " (2)".
 * @returns {{ outputs: string[], skipped: string[], duplicates: {name: string, size: number, duplicateOf: string}[] }}
 */
export function moveOutputs(stageDir, groupDir, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  fs.mkdirSync(groupDir, { recursive: true })
  const outputs = []
  const skipped = []
  const duplicates = []
  const existing = new Map()
  /** size -> [{ name, path, md5 }] — md5 is computed lazily only when sizes match. */
  const bySize = new Map()
  const addIndex = (name, full, md5) => {
    existing.set(name, full)
    let stat
    try {
      stat = fs.statSync(full)
    } catch {
      return
    }
    if (!bySize.has(stat.size)) bySize.set(stat.size, [])
    bySize.get(stat.size).push({ name, path: full, md5: md5 || null })
  }
  for (const name of fs.readdirSync(groupDir)) {
    const full = path.join(groupDir, name)
    try {
      if (fs.statSync(full).isFile()) addIndex(name, full, null)
    } catch {
      /* ignore */
    }
  }
  const files = listFiles(stageDir).filter((file) => path.basename(file) !== LOG_NAME)
  for (const file of files) {
    const stageStat = fs.statSync(file)
    let targetName = path.basename(file)

    // Content dedupe: same size + same md5 => keep the existing copy, delete
    // the newly unpacked one (regardless of file name).
    let duplicateOf = null
    const sameSize = bySize.get(stageStat.size)
    if (sameSize && sameSize.length > 0) {
      let hash = null
      for (const candidate of sameSize) {
        try {
          if (!candidate.md5) candidate.md5 = md5File(candidate.path)
        } catch {
          continue
        }
        if (hash === null) hash = md5File(file)
        if (candidate.md5 === hash) {
          duplicateOf = candidate
          break
        }
      }
    }
    if (duplicateOf) {
      duplicates.push({ name: targetName, size: stageStat.size, duplicateOf: duplicateOf.name })
      log(`内容重复（大小与 MD5 相同），已删除：${targetName}（与已有 ${duplicateOf.name} 相同）`)
      fs.unlinkSync(file)
      continue
    }
    if (existing.has(targetName)) {
      const ext = path.extname(targetName)
      const base = targetName.slice(0, targetName.length - ext.length)
      for (let index = 2; index < 100; index++) {
        const candidate = `${base} (${index})${ext}`
        if (!existing.has(candidate)) {
          targetName = candidate
          break
        }
      }
    }
    const finalPath = path.join(groupDir, targetName)
    fs.renameSync(file, finalPath)
    addIndex(targetName, finalPath, null)
    outputs.push(targetName)
    log(`已放入下载目录：${targetName}`)
  }
  return { outputs, skipped, duplicates }
}
