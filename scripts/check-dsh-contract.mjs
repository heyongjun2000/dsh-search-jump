#!/usr/bin/env node
/**
 * DSH 运行时契约检查。
 *
 * 本插件依赖三处**非公开**的 DOM/语义契约（DSH 升级时最容易碎的地方）：
 *   1. 会话滚动容器 `[data-conversation-scroll]`
 *   2. 会话根节点 `[data-conversation-session]`
 *   3. 消息行 `[data-chat-turn]`
 *   4. 轮次轨道刻度 `button[data-index]` + `aria-label`（chat.turnNavigation.jump / jumpLoad）
 *
 * 这个脚本直接读 DSH 安装目录里的 `app.asar`，确认这些标记仍然存在。
 * 找不到安装目录时**跳过**（退出码 0），这样在 GitHub Actions 上也能跑。
 *
 * 用法：
 *   node scripts/check-dsh-contract.mjs
 *   DSH_INSTALL_DIR=/path/to/dsh/node_modules/@deepseek-ai/dsh node scripts/check-dsh-contract.mjs
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const DEFAULT_INSTALL = 'D:\\deepseek harness\\resources\\app.asar\\dsh'
const installDir = process.env.DSH_INSTALL_DIR || DEFAULT_INSTALL

/** 从 DSH 安装目录反推 app.asar 的位置。 */
function resolveAsar (dir) {
  const idx = dir.toLowerCase().indexOf('app.asar')
  if (idx === -1) return null
  return dir.slice(0, idx + 'app.asar'.length)
}

/** 极简 asar 读取：解析头部的 JSON 目录，按名字取文件内容。 */
function openAsar (asarPath) {
  const data = readFileSync(asarPath)
  const headerSize = data.readUInt32LE(4)
  const jsonSize = data.readUInt32LE(12)
  const header = JSON.parse(data.subarray(16, 16 + jsonSize).toString('utf8'))
  const base = 8 + headerSize

  const files = new Map()
  const walk = (node, prefix) => {
    for (const [name, value] of Object.entries(node.files ?? {})) {
      const path = prefix + '/' + name
      if (value.files) walk(value, path)
      else if (value.offset !== undefined) files.set(path, { offset: base + Number(value.offset), size: Number(value.size) })
    }
  }
  walk(header, '')

  const read = (suffix) => {
    for (const [path, meta] of files) {
      if (path.endsWith(suffix)) return data.subarray(meta.offset, meta.offset + meta.size).toString('utf8')
    }
    return null
  }
  return { read, count: files.size }
}

const asarPath = resolveAsar(installDir)
if (asarPath === null || !existsSync(asarPath)) {
  console.log('check-dsh-contract: 未找到 DSH 安装（跳过）')
  console.log(`  期望路径：${installDir}`)
  console.log('  可通过 DSH_INSTALL_DIR 指定，例如：DSH_INSTALL_DIR=/usr/lib/dsh/node_modules/@deepseek-ai/dsh')
  process.exit(0)
}

const asar = openAsar(asarPath)
const chat = asar.read('dsh-client-ui-chat/lib/client.js')
const conversation = asar.read('dsh-client-ui-conversation/lib/client.js')

if (chat === null || conversation === null) {
  console.log('check-dsh-contract: asar 里没有找到 ui-chat / ui-conversation 的 client 产物（跳过）')
  process.exit(0)
}

const checks = [
  ['会话滚动容器 data-conversation-scroll', conversation.includes('data-conversation-scroll') || chat.includes('data-conversation-scroll')],
  ['会话根节点 data-conversation-session', conversation.includes('data-conversation-session')],
  ['消息行 data-chat-turn', chat.includes('data-chat-turn')],
  ['轮次刻度 button[data-index]', chat.includes('data-index')],
  ['轮次刻度 aria-label 文案键 turnNavigation.jump', chat.includes('turnNavigation.jump')],
  ['中文跳转文案「跳转到第」', chat.includes('跳转到第')],
  ['中文加载跳转文案「加载并跳转到第」', chat.includes('加载并跳转到第')],
]

let failed = 0
console.log('check-dsh-contract: ' + asarPath)
for (const [label, ok] of checks) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}`)
  if (!ok) failed += 1
}

if (failed > 0) {
  console.log(`\n${failed} 项契约缺失 —— DSH 升级后需要更新 client.js 的选择器，或调整 jumpToTurn 的兜底策略。`)
  process.exit(1)
}
console.log('\n全部契约仍在，跳转逻辑可沿用。')
