import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
// .env 在项目根目录（apps/server/src/ 的上级两级 → 项目根）
const envPath = resolve(__dirname, '..', '..', '..', '.env')

// 读取 .env 文件并设置到 process.env
try {
  const content = readFileSync(envPath, 'utf-8')
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx === -1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const value = trimmed.slice(eqIdx + 1).trim()
    if (!process.env[key]) {
      process.env[key] = value
    }
  }
  console.log(`[dotenv] 已加载 ${envPath}`)
  console.log(`[dotenv] LLM_API_KEY=${process.env.LLM_API_KEY ? '已设置' : '未设置'}`)
  console.log(`[dotenv] LLM_MODEL=${process.env.LLM_MODEL || '未设置'}`)
} catch (e) {
  // .env 文件不存在则不处理
}