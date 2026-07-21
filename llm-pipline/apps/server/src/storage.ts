import fs from 'node:fs'
import path from 'node:path'
import type { ReviewInput, ReviewComment } from '@review/shared'

/**
 * 结果持久化模块
 *
 * 将审查结果保存到本地文件系统，支持查询历史记录
 * 存储路径: <项目根>/results/
 */

const RESULTS_DIR = path.resolve(process.cwd(), 'results')

/** 单条审查记录 */
export interface ReviewRecord {
  /** 记录 ID（时间戳） */
  id: string
  /** 审查时间 */
  createdAt: string
  /** 输入信息 */
  input: Pick<ReviewInput, 'repoName' | 'sourceBranch' | 'targetBranch' | 'commitMessage' | 'title'>
  /** 审查统计 */
  stats: {
    totalFiles: number
    reviewedFiles: number
    discardedFiles: number
    commentCount: number
    highCount: number
    mediumCount: number
    elapsed: number
  }
  /** 审查结果 */
  comments: ReviewComment[]
}

function ensureDir() {
  if (!fs.existsSync(RESULTS_DIR)) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true })
  }
}

/**
 * 保存一条审查记录
 */
export function saveReviewRecord(params: {
  input: ReviewInput
  comments: ReviewComment[]
  stats: {
    totalFiles: number
    reviewedFiles: number
    discardedFiles: number
    elapsed: number
  }
}): string {
  ensureDir()

  const now = new Date()
  const id = `${now.getTime()}`
  const record: ReviewRecord = {
    id,
    createdAt: now.toISOString(),
    input: {
      repoName: params.input.repoName,
      sourceBranch: params.input.sourceBranch,
      targetBranch: params.input.targetBranch,
      commitMessage: params.input.commitMessage,
      title: params.input.title,
    },
    stats: {
      totalFiles: params.stats.totalFiles,
      reviewedFiles: params.stats.reviewedFiles,
      discardedFiles: params.stats.discardedFiles,
      commentCount: params.comments.length,
      highCount: params.comments.filter((c) => c.severity === 'High').length,
      mediumCount: params.comments.filter((c) => c.severity === 'Medium').length,
      elapsed: params.stats.elapsed,
    },
    comments: params.comments,
  }

  const filePath = path.join(RESULTS_DIR, `${id}.json`)
  fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf-8')
  console.log(`[Storage] 已保存审查记录: ${filePath}`)

  return id
}

/**
 * 获取所有审查记录列表（不含评论详情）
 */
export function listReviewRecords(limit: number = 20): Array<{
  id: string
  createdAt: string
  repoName: string
  commentCount: number
  highCount: number
  mediumCount: number
}> {
  ensureDir()

  const files = fs.readdirSync(RESULTS_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, limit)

  return files.map((f) => {
    const content = fs.readFileSync(path.join(RESULTS_DIR, f), 'utf-8')
    const record: ReviewRecord = JSON.parse(content)
    return {
      id: record.id,
      createdAt: record.createdAt,
      repoName: record.input.repoName,
      commentCount: record.stats.commentCount,
      highCount: record.stats.highCount,
      mediumCount: record.stats.mediumCount,
    }
  })
}

/**
 * 获取单条审查记录详情
 */
export function getReviewRecord(id: string): ReviewRecord | null {
  ensureDir()

  const filePath = path.join(RESULTS_DIR, `${id}.json`)
  if (!fs.existsSync(filePath)) return null

  const content = fs.readFileSync(filePath, 'utf-8')
  return JSON.parse(content)
}