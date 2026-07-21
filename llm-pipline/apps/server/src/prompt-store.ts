import fs from 'node:fs'
import path from 'node:path'

/**
 * Prompt 版本管理 + Git 回滚
 *
 * 每次 Master Prompt 变更时自动保存版本，
 * 支持查看历史版本和回滚操作。
 */

const PROMPTS_DIR = path.resolve(process.cwd(), 'prompts')

interface PromptVersion {
  /** 版本号（时间戳） */
  version: string
  /** 创建时间 */
  createdAt: string
  /** 变更说明 */
  changelog: string
  /** Prompt 内容长度 */
  contentLength: number
  /** 关联的 Git commit（可选） */
  gitCommit?: string
}

function ensureDir() {
  if (!fs.existsSync(PROMPTS_DIR)) {
    fs.mkdirSync(PROMPTS_DIR, { recursive: true })
  }
}

/**
 * 保存当前 Prompt 版本
 */
export function savePromptVersion(
  content: string,
  changelog: string = '',
): string {
  ensureDir()

  const now = new Date()
  const version = now.getTime().toString()
  const record: PromptVersion = {
    version,
    createdAt: now.toISOString(),
    changelog,
    contentLength: content.length,
  }

  // 尝试获取当前 Git commit
  try {
    const { execSync } = require('node:child_process')
    record.gitCommit = execSync('git rev-parse --short HEAD', {
      encoding: 'utf-8',
      timeout: 3000,
      stdio: 'pipe',
    }).trim()
  } catch {
    // 不在 Git 仓库中时跳过
  }

  // 保存版本元数据
  fs.writeFileSync(
    path.join(PROMPTS_DIR, `${version}.json`),
    JSON.stringify(record, null, 2),
    'utf-8',
  )

  // 保存 Prompt 内容
  fs.writeFileSync(path.join(PROMPTS_DIR, `${version}.prompt.md`), content, 'utf-8')

  // 更新 latest 软链接（复制一份作为当前版本）
  fs.writeFileSync(path.join(PROMPTS_DIR, 'latest.prompt.md'), content, 'utf-8')

  console.log(`[Prompt] 已保存版本 ${version}: ${changelog || '无说明'}`)
  return version
}

/**
 * 获取 Prompt 版本列表
 */
export function listPromptVersions(limit: number = 20): PromptVersion[] {
  ensureDir()

  const files = fs.readdirSync(PROMPTS_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, limit)

  return files.map((f) => {
    const content = fs.readFileSync(path.join(PROMPTS_DIR, f), 'utf-8')
    return JSON.parse(content) as PromptVersion
  })
}

/**
 * 获取指定版本的 Prompt 内容
 */
export function getPromptVersion(version: string): {
  meta: PromptVersion
  content: string
} | null {
  ensureDir()

  const metaPath = path.join(PROMPTS_DIR, `${version}.json`)
  const contentPath = path.join(PROMPTS_DIR, `${version}.prompt.md`)

  if (!fs.existsSync(metaPath) || !fs.existsSync(contentPath)) return null

  const meta: PromptVersion = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
  const content = fs.readFileSync(contentPath, 'utf-8')

  return { meta, content }
}

/**
 * 回滚到指定版本
 */
export function rollbackPrompt(version: string): boolean {
  const versionData = getPromptVersion(version)
  if (!versionData) return false

  // 将指定版本内容写回 latest
  fs.writeFileSync(path.join(PROMPTS_DIR, 'latest.prompt.md'), versionData.content, 'utf-8')

  console.log(`[Prompt] 已回滚到版本 ${version}: ${versionData.meta.changelog}`)
  return true
}

/**
 * 获取当前最新 Prompt 内容
 */
export function getLatestPrompt(): string | null {
  ensureDir()

  const latestPath = path.join(PROMPTS_DIR, 'latest.prompt.md')
  if (!fs.existsSync(latestPath)) return null

  return fs.readFileSync(latestPath, 'utf-8')
}