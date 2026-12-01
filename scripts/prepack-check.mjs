#!/usr/bin/env node
/**
 * 发布前清单检查：不联网、无依赖，纯读文件。
 * 用于 `npm pack` 之前和 CI 里确认清单自洽。
 */
import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const problems = []
const notes = []

function must (condition, message) {
  if (!condition) problems.push(message)
}

function read (path) {
  return readFileSync(join(root, path), 'utf8')
}

const manifest = JSON.parse(read('package.json'))

// —— 清单字段 ——
must(manifest.name === 'dsh-search-jump', `package.json name 应为 dsh-search-jump，实际 ${manifest.name}`)
must(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(manifest.version)), `version 不是合法 semver：${manifest.version}`)
must(manifest.type === 'module', 'type 必须是 module')
must(manifest.license === 'MIT', 'license 应为 MIT')
must(typeof manifest.engines?.dsh === 'string' && manifest.engines.dsh.length > 0, '缺少 engines.dsh')
must(typeof manifest.engines?.node === 'string', '缺少 engines.node')
must(manifest.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch 应指向 ./cordis.patch.yml')
must(manifest.dsh?.client?.platform === 'web', 'dsh.client.platform 应为 web')
must(!manifest.dependencies || Object.keys(manifest.dependencies).length === 0, '不应有运行时 dependencies（零依赖承诺）')

// —— 必需文件 ——
for (const file of ['lib/index.js', 'client.js', 'cordis.patch.yml', 'README.md', 'LICENSE', 'CHANGELOG.md']) {
  must(existsSync(join(root, file)), `缺少必需文件：${file}`)
}

// —— cordis 补丁与包名一致 ——
if (existsSync(join(root, 'cordis.patch.yml'))) {
  const patch = read('cordis.patch.yml')
  must(patch.includes(`name: ${manifest.name}`), `cordis.patch.yml 里没有 name: ${manifest.name}`)
  must(/id:\s*search-jump/.test(patch), 'cordis.patch.yml 里缺少 id: search-jump')
}

// —— host 入口的关键契约 ——
if (existsSync(join(root, 'lib/index.js'))) {
  const host = read('lib/index.js')
  must(/export\s+const\s+inject\s*=\s*\[[^\]]*'webServer'/.test(host), "lib/index.js 的 inject 缺少 'webServer'")
  must(/export\s+const\s+inject\s*=\s*\[[^\]]*'sessionQuery'/.test(host), "lib/index.js 的 inject 缺少 'sessionQuery'")
  must(/rejectCrossSite/.test(host), 'lib/index.js 缺少跨站请求防护')
  must(/ctx\.webServer\.register/.test(host), 'lib/index.js 未注册 webServer 路由')
}

// —— client 入口的关键契约 ——
if (existsSync(join(root, 'client.js'))) {
  const client = read('client.js')
  must(/__ModuleLoader__\.load/.test(client), 'client.js 缺少 window.__ModuleLoader__.load 外壳')
  must(/data-chat-turn/.test(client), 'client.js 跳转逻辑缺少 data-chat-turn 选择器')
  must(/data-conversation-scroll/.test(client), 'client.js 跳转逻辑缺少 data-conversation-scroll 选择器')
  must(/button\[data-index\]/.test(client), 'client.js 跳转逻辑缺少轮次轨道 button[data-index] 选择器')
  must(/aria-label/.test(client) && /第\s*(\d+)\s*轮/.test(client), 'client.js 跳转逻辑缺少轮次轨道 aria-label 匹配')
  must(/__DSJ_DEBUG__/.test(client), 'client.js 缺少 __DSJ_DEBUG__ 诊断开关')
}

// —— 语法检查（与 CI 同口径）——
// 注意：部分受限环境不允许捕获子进程 stdio（EPERM），这里用 'ignore'，
// 只依据退出码判断语法是否通过。
for (const file of ['lib/index.js', 'client.js', 'scripts/check.mjs']) {
  if (!existsSync(join(root, file))) continue
  try {
    execFileSync(process.execPath, ['--check', join(root, file)], { stdio: 'ignore' })
  } catch {
    problems.push(`${file} 语法检查失败（node --check 非零退出）`)
  }
}

// —— 文档一致性（软提示）——
const changelog = existsSync(join(root, 'CHANGELOG.md')) ? read('CHANGELOG.md') : ''
if (!changelog.includes(`[${manifest.version}]`)) {
  notes.push(`CHANGELOG.md 里没有 ${manifest.version} 的小节（发布前应补上）`)
}

console.log(`dsh-search-jump ${manifest.version} · 发布前检查`)
for (const note of notes) console.log(`  note  ${note}`)
if (problems.length === 0) {
  console.log('  ok    全部检查通过')
  process.exit(0)
}
for (const problem of problems) console.log(`  FAIL  ${problem}`)
console.log(`\n共 ${problems.length} 项未通过`)
process.exit(1)
