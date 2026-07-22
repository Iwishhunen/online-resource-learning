import type { ReviewComment, ReviewInput, StructuredReviewOutput } from '@review/shared'

/**
 * 结果回写模块
 *
 * 按 GitLab AI Review 格式回写：
 * 1. MR 级别汇总评论（摘要 + 文件变更表格）
 * 2. 行内评论（贴在具体代码行上）
 * 3. 修复建议（suggestion diff 格式）
 */

// ============================================================
// 配置
// ============================================================

interface GitLabConfig {
  baseUrl: string
  accessToken: string
  projectId: number
  mergeRequestIid: number
}

// ============================================================
// GitLab API
// ============================================================

/**
 * 创建 MR 全局评论（Notes API）
 */
async function createMRNote(
  config: GitLabConfig,
  body: string,
): Promise<boolean> {
  try {
    const url = `${config.baseUrl}/api/v4/projects/${config.projectId}/merge_requests/${config.mergeRequestIid}/notes`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'PRIVATE-TOKEN': config.accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ body }),
    })

    if (!response.ok) {
      const errText = await response.text()
      console.error(`[GitLab] 全局评论失败 [${response.status}]: ${errText}`)
      return false
    }
    console.log('[GitLab] 全局评论成功')
    return true
  } catch (err) {
    console.error('[GitLab] 全局评论异常:', err)
    return false
  }
}

/**
 * 创建行内评论（Discussions API）
 */
async function createInlineComment(
  config: GitLabConfig,
  filePath: string,
  line: number,
  body: string,
  baseSha: string = '',
  headSha: string = '',
  startSha: string = '',
): Promise<boolean> {
  try {
    const url = `${config.baseUrl}/api/v4/projects/${config.projectId}/merge_requests/${config.mergeRequestIid}/discussions`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'PRIVATE-TOKEN': config.accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        body,
        position: {
          base_sha: baseSha,
          head_sha: headSha,
          start_sha: startSha || baseSha,
          new_path: filePath,
          new_line: line,
          position_type: 'text',
        },
      }),
    })

    if (!response.ok) {
      const errText = await response.text()
      console.error(`[GitLab] 行内评论失败 [${response.status}]: ${errText}`)
      // 回退到全局评论
      return await createMRNote(config, `**${filePath}:${line}**\n\n${body}`)
    }
    console.log(`[GitLab] 行内评论成功: ${filePath}:${line}`)
    return true
  } catch (err) {
    console.error('[GitLab] 行内评论异常:', err)
    return false
  }
}

// ============================================================
// 格式化函数
// ============================================================

/**
 * 格式化 MR 汇总评论（GitLab AI Review 风格）
 */
export function formatSummaryComment(
  input: ReviewInput,
  output: StructuredReviewOutput,
): string {
  let comment = `## AI审查\n\n`
  comment += `**摘要：**\n${output.summary}\n\n`

  // 文件变更表格
  if (output.fileChanges.length > 0) {
    comment += `**变更：**\n\n`
    comment += `| 文件名称 | 摘要内容 |\n`
    comment += `|---------|---------|\n`
    for (const fc of output.fileChanges) {
      comment += `| \`${fc.file}\` | ${fc.summary} |\n`
    }
    comment += `\n`
  }

  // 问题统计
  const severeCount = output.issues.filter((i) => i.severity === '严重').length
  const normalCount = output.issues.filter((i) => i.severity === '一般').length
  if (output.issues.length > 0) {
    comment += `**审查发现：** 🔴 ${severeCount} 个严重 | 🟡 ${normalCount} 个一般\n`
  } else {
    comment += `**审查结果：** ✅ 未发现实质性逻辑错误或安全漏洞\n`
  }

  return comment
}

/**
 * 格式化行内审查评论（GitLab AI Review 风格）
 */
export function formatInlineComment(
  issue: StructuredReviewOutput['issues'][number],
  suggestionDiff?: string,
): string {
  const severityEmoji = issue.severity === '严重' ? '🔴' : '🟡'

  let body = `审查建议：${issue.description}\n\n`
  body += `建议范围：本次代码改动。\n`
  body += `建议类别：${issue.category}。\n`
  body += `严重程度：${issue.severity}\n`

  // 如果有修复建议，添加 suggestion diff
  if (suggestionDiff || issue.suggestion) {
    body += `\n变更建议 👇\n`
    body += `\`\`\`suggestion\n${suggestionDiff || issue.suggestion}\n\`\`\`\n`
  }

  return body
}

// ============================================================
// 主入口
// ============================================================

/**
 * 回写审查结果到 GitLab MR
 *
 * 流程：
 * 1. 写汇总评论（Notes API）
 * 2. 逐条写行内评论（Discussions API）
 */
export async function writeReviewToMR(
  config: GitLabConfig,
  input: ReviewInput,
  output: StructuredReviewOutput,
): Promise<{ summaryOk: number; inlineOk: number; inlineFailed: number }> {
  let summaryOk = 0
  let inlineOk = 0
  let inlineFailed = 0

  // 1. 写汇总评论
  const summaryBody = formatSummaryComment(input, output)
  const summaryResult = await createMRNote(config, summaryBody)
  if (summaryResult) summaryOk = 1

  // 2. 写行内评论（逐条）
  for (const issue of output.issues) {
    if (!issue.file || issue.line <= 0) continue

    const inlineBody = formatInlineComment(issue)
    const ok = await createInlineComment(config, issue.file, issue.line, inlineBody)
    if (ok) inlineOk++
    else inlineFailed++
  }

  return { summaryOk, inlineOk, inlineFailed }
}

// ============================================================
// 保留旧版接口兼容
// ============================================================

/**
 * 生成审查摘要评论（旧版兼容）
 */
export function buildSummaryComment(
  input: ReviewInput,
  comments: ReviewComment[],
): string {
  const highCount = comments.filter((c) => c.severity === 'High').length
  const mediumCount = comments.filter((c) => c.severity === 'Medium').length

  let summary = `## 🤖 AI Code Review 报告\n\n`
  summary += `**仓库**: ${input.repoName}\n`
  summary += `**分支**: ${input.sourceBranch} → ${input.targetBranch}\n`
  summary += `**审查结果**: 🔴 ${highCount} 个严重 | 🟡 ${mediumCount} 个中等\n\n`

  if (comments.length === 0) {
    summary += `✅ 未发现实质性逻辑错误或安全漏洞，审查通过。\n`
    return summary
  }

  // 按严重程度分组
  const highComments = comments.filter((c) => c.severity === 'High')
  const mediumComments = comments.filter((c) => c.severity === 'Medium')

  if (highComments.length > 0) {
    summary += `### 🔴 严重问题\n\n`
    for (const c of highComments) {
      summary += `**${c.filePath}** — ${c.category}\n\n`
      summary += `> ${c.comment}\n\n`
      if (c.suggestionCode) {
        summary += "```\n" + c.suggestionCode + "\n```\n\n"
      }
    }
  }

  if (mediumComments.length > 0) {
    summary += `### 🟡 中等问题\n\n`
    for (const c of mediumComments) {
      summary += `**${c.filePath}** — ${c.category}\n\n`
      summary += `> ${c.comment}\n\n`
      if (c.suggestionCode) {
        summary += "```\n" + c.suggestionCode + "\n```\n\n"
      }
    }
  }

  summary += `---\n`
  summary += `_🤖 由 AI Code Review 自动生成_`

  return summary
}

/**
 * 格式化单条评论
 */
export function formatComment(comment: ReviewComment): string {
  const severityEmoji = comment.severity === 'High' ? '🔴' : '🟡'

  let body = `${severityEmoji} **${comment.severity}** | ${comment.category}\n\n`
  body += `${comment.comment}\n`

  if (comment.suggestionCode) {
    body += `\n\`\`\`\n${comment.suggestionCode}\n\`\`\`\n`
  }

  return body
}

// 兼容旧版导出
export { createMRNote as createGitLabNote }

export async function writeCommentsToGitLab(
  config: GitLabConfig,
  comments: ReviewComment[],
  baseSha: string,
  headSha: string,
): Promise<{ success: number; failed: number }> {
  let success = 0
  let failed = 0
  for (const comment of comments) {
    const body = formatComment(comment)
    const ok = await createMRNote(config, body)
    if (ok) success++
    else failed++
    await new Promise((r) => setTimeout(r, 300))
  }
  return { success, failed }
}