#!/usr/bin/env node
/**
 * 不依赖 DSH 的独立运行器：凌晨 1:00 自动检测迅雷分享更新 → 下载 → 解压到工作区 `下载`。
 *
 * 它直接复用插件 host 的 `createStore()`（lib/xunlei.js 的接口、lib/unpack.js 的解压、
 * 状态/补档识别/去重/清云盘副本都在同一份代码里），与 DSH 插件共用 `xunlei-data/state.json`，
 * 所以两边看到的是同一份「已下载 / 新文件 / 失败」记录，不会重复下载也不会互相覆盖。
 *
 * 用法（由 install-autostart.ps1 注册的「任务计划程序」任务调用）：
 *   node run.mjs --scheduled   每天 01:00 的定时任务：到点就跑一次
 *   node run.mjs --once        开机/登录时调用：只有已过 01:00 且今天还没跑过才补跑
 *   node run.mjs --repair      每周六 02:00 的定时任务：补做 1 点没跑成的检测 + 重试失败项
 *   node run.mjs --check       只检查分享列表、不下载（调试）
 *   node run.mjs --force       忽略时间/心跳/今天已跑 等判断，强制跑一次（调试）
 *
 * 与 DSH 插件同时运行时的规则：
 *   - 插件每 30 秒刷新 `xunlei-data/plugin-heartbeat.json`；心跳 90 秒内都算「插件在运行」，
 *     独立脚本会跳过，交给插件自己的定时器处理；反之插件没在运行（DSH 关了）就由脚本接手。
 *   - 插件里关掉「自动任务」开关（state.autoEnabled=false）后，独立脚本也不跑。
 *
 * 配置默认从插件 `cordis.patch.yml` 读取（shareUrl / passCode / downloadDir / dataDir /
 * autoHour / repairHour / repairDay），可用环境变量 XUNLEI_UPDATER_DATA_DIR /
 * XUNLEI_UPDATER_DOWNLOAD_DIR 覆盖目录。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore } from '../index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.dirname(here)

/* ------------------------------------------------ config from cordis.patch.yml */

function readPatchConfig() {
  const out = {}
  let text = ''
  try {
    text = fs.readFileSync(path.join(pluginRoot, 'cordis.patch.yml'), 'utf8')
  } catch {
    return out
  }
  const keys = ['shareUrl', 'passCode', 'downloadDir', 'dataDir', 'autoHour', 'repairHour', 'repairDay', 'autoEnabled']
  for (const key of keys) {
    const match = text.match(new RegExp('^\\s*' + key + ':\\s*(.+?)\\s*$', 'm'))
    if (!match) continue
    let value = match[1].trim()
    if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
      value = value.slice(1, -1)
    } else if (value === 'true') {
      value = true
    } else if (value === 'false') {
      value = false
    } else if (/^\d+$/.test(value)) {
      value = Number(value)
    }
    out[key] = value
  }
  return out
}

const patch = readPatchConfig()
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const dataDir = process.env.XUNLEI_UPDATER_DATA_DIR || patch.dataDir || path.join(dshHome, 'xunlei-updater')
const downloadDir = process.env.XUNLEI_UPDATER_DOWNLOAD_DIR || patch.downloadDir || path.join(dataDir, '下载')
const heartbeatFile = path.join(dataDir, 'plugin-heartbeat.json')
const lockFile = path.join(dataDir, 'standalone.lock')
const logFile = path.join(dataDir, 'standalone.log')
const LOG_CAP = 300

try {
  fs.mkdirSync(dataDir, { recursive: true })
} catch {
  /* reported by say() below if it matters */
}

/* --------------------------------------------------------------------- args */

const argv = process.argv.slice(2)
const has = (name) => argv.includes(name)
let mode = 'once'
if (has('--scheduled')) mode = 'scheduled'
else if (has('--repair')) mode = 'repair'
else if (has('--force')) mode = 'force'
else if (has('--check')) mode = 'check'

const modeLabels = {
  scheduled: '每日定时',
  once: '登录补跑',
  repair: '周六修复',
  check: '仅检查',
  force: '强制',
}

/* ------------------------------------------------------------------ logging */

function trimLog() {
  try {
    const stat = fs.statSync(logFile)
    if (stat.size < 512 * 1024) return
    const lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/)
    fs.writeFileSync(logFile, lines.slice(-LOG_CAP).join('\n') + '\n', 'utf8')
  } catch {
    /* ignore */
  }
}

function say(line) {
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false })
  const entry = `[${stamp}] [${mode}] ${line}`
  try {
    trimLog()
    fs.appendFileSync(logFile, entry + '\n', 'utf8')
  } catch {
    /* ignore */
  }
  console.log(entry)
}

/* -------------------------------------------------------------------- utils */

function ymdOf(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function pluginAlive() {
  try {
    const heartbeat = JSON.parse(fs.readFileSync(heartbeatFile, 'utf8'))
    return Boolean(heartbeat && typeof heartbeat.at === 'number' && Date.now() - heartbeat.at < 90_000)
  } catch {
    return false
  }
}

function acquireLock() {
  try {
    const stat = fs.statSync(lockFile)
    // A lock older than 20 minutes is stale (a crashed / killed run).
    if (Date.now() - stat.mtimeMs > 20 * 60_000) fs.unlinkSync(lockFile)
  } catch {
    /* no lock yet */
  }
  try {
    const fd = fs.openSync(lockFile, 'wx')
    fs.writeSync(fd, JSON.stringify({ at: Date.now(), pid: process.pid, mode }))
    fs.closeSync(fd)
    return true
  } catch {
    return false
  }
}

function releaseLock() {
  try {
    fs.unlinkSync(lockFile)
  } catch {
    /* ignore */
  }
}

function describeRepair(result) {
  if (!result) return '无结果'
  const parts = []
  if (result.checked) parts.push(`补做检查 ${result.found} 个新文件`)
  parts.push(`重试 ${result.retried} 个`, `成功 ${result.fixed} 个`, `仍失败 ${result.failed} 个`)
  if (result.error) parts.push(`报错：${result.error}`)
  return parts.join('，')
}

/* --------------------------------------------------------------------- main */

async function main() {
  if (!acquireLock()) {
    say('另一个独立任务正在运行（standalone.lock 存在），跳过')
    return
  }
  try {
    const now = new Date()
    const ymd = ymdOf(now)

    if (mode !== 'force' && mode !== 'check' && pluginAlive()) {
      say('DSH 插件正在运行（心跳新鲜），跳过本次独立任务，交给插件处理')
      return
    }

    const store = createStore({
      shareUrl: patch.shareUrl,
      passCode: patch.passCode,
      downloadDir,
      dataDir,
      autoHour: patch.autoHour,
      repairHour: patch.repairHour,
      repairDay: patch.repairDay,
      autoEnabled: patch.autoEnabled,
    })
    const state = store._state()

    if (mode === 'check') {
      say(`开始检查（只检查不下载），数据目录 ${dataDir}`)
      await store.check()
      const snapshot = store.snapshot()
      const fresh = (snapshot.newFiles || []).map((file) => (file.folder ? `${file.folder}/${file.name}` : file.name))
      const shares = Array.isArray(snapshot.shares) ? snapshot.shares : []
      const titles = shares.map((item) => `「${item.title || item.rootName || item.shareId}」`).join('、')
      const current = snapshot.share ? `当前分享「${snapshot.share.title || snapshot.share.rootName || snapshot.share.shareId}」` : '当前分享'
      say(
        `检查完成：共 ${shares.length} 个分享${titles ? ' ' + titles : ''}，${current} ${snapshot.files.length} 个文件，全部新文件 ${fresh.length} 个${fresh.length ? '：' + fresh.slice(0, 6).join('、') + (fresh.length > 6 ? ' 等' : '') : ''}`,
      )
      return
    }

    if (mode !== 'force' && state.autoEnabled === false) {
      say('自动任务已关闭（state.autoEnabled=false，可在面板上重新打开），跳过')
      return
    }

    if (mode === 'repair') {
      if (state.lastRepairDate === ymd) {
        say('今天已经做过自动修复（lastRepairDate 是今天），跳过')
        return
      }
      say('开始自动修复（周六 2:00 任务）：补做错过的检测 + 重试失败项')
      await store.runRepair('timer')
      say('自动修复完成：' + describeRepair(store._state().lastRepairResult))
      return
    }

    if (mode === 'once') {
      if (state.lastAutoDate === ymd) {
        say('今天 1 点的自动检测已经跑过（lastAutoDate 是今天），跳过')
        return
      }
      if (now.getHours() < Number(state.autoHour)) {
        say(`还没到 ${state.autoHour}:00，等每日定时任务触发`)
        return
      }
    } else if (mode === 'scheduled') {
      if (state.lastAutoDate === ymd) {
        say('今天 1 点的自动检测已经跑过（lastAutoDate 是今天），跳过')
        return
      }
    } else if (mode === 'force') {
      if (state.lastAutoDate === ymd) say('今天已经跑过自动检测，但 --force 仍强制执行')
    }

    // runAuto() returns early when autoEnabled is false; --force overrides that
    // for this one run and restores the flag afterwards.
    const restoreDisabled = mode === 'force' && state.autoEnabled === false
    if (restoreDisabled) state.autoEnabled = true

    say(`开始自动检测（每天 ${state.autoHour}:00；${modeLabels[mode]}）`)
    try {
      await store.runAuto()
    } finally {
      if (restoreDisabled) store.setAuto(false)
    }
    const result = store._state().lastAutoResult || {}
    if (result.error) {
      say(`自动检测失败：${result.error}`)
    } else {
      say(`自动检测完成：发现 ${result.found || 0} 个新文件，成功 ${result.downloaded || 0} 个，失败 ${result.failed || 0} 个`)
    }
  } finally {
    releaseLock()
  }
}

main().catch((error) => {
  say('独立任务运行失败：' + (error && error.message ? error.message : String(error)))
  process.exitCode = 1
})
