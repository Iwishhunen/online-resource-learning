import type { ReviewComment, ReviewInput, StructuredReviewOutput } from '@review/shared'

interface GitLabConfig {
  baseUrl: string
  accessToken: string
  projectId: number
  mergeRequestIid: number
}

// ============================================================
// GitLab API
// ============================================================

async function createMRNote(config: GitLabConfig, body: string): Promise<boolean> {
  try {
    const url = `${config.baseUrl}/api/v4/projects/${config.projectId}/merge_requests/${config.mergeRequestIid}/notes`
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'PRIVATE-TOKEN': config.accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    })
    if (!response.ok) {
      console.error(`[GitLab] 全局评论失败 [${response.status}]`)
      return false
    }
    console.log('[GitLab] 全局评论成功')
    return true
  } catch (err) {
    console.error('[GitLab] 全局评论异常:', err)
    return false
  }
}

async function createInlineComment(
  config: GitLabConfig,
  filePath: string,
  line: number,
  body: string,
  baseSha: string,
  headSha: string,
  startSha: string,
): Promise<boolean> {
  try {
    const url = `${config.baseUrl}/api/v4/projects/${config.projectId}/merge_requests/${config.mergeRequestIid}/discussions`

    // 使用 JSON 格式
    const payload = {
      body,
      position: {
        position_type: 'text',
        base_sha: baseSha,
        head_sha: headSha,
        start_sha: startSha,
        new_path: filePath,
        new_line: line,
      },
    }

    console.log(`[GitLab] 行内评论: ${filePath}:${line}`)

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'PRIVATE-TOKEN': config.accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })

    if (!response.ok) {
      const errText = await response.text()
      console.error(`[GitLab] 行内评论失败 [${response.status}]: ${errText}`)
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

export function formatSummaryComment(input: ReviewInput, output: StructuredReviewOutput): string {
  let comment = `## AI审查\n\n`
  comment += `**摘要：**\n${output.summary}\n\n`
  if (output.fileChanges.length > 0) {
    comment += `**变更：**\n\n| 文件名称 | 摘要内容 |\n|---------|----------|\n`
    for (const fc of output.fileChanges) {
      comment += `| \`${fc.file}\` | ${fc.summary} |\n`
    }
    comment += `\n`
  }
  const severeCount = output.issues.filter((i) => i.severity === '严重').length
  const normalCount = output.issues.filter((i) => i.severity === '一般').length
  if (output.issues.length > 0) {
    comment += `**审查发现：** 🔴 ${severeCount} 个严重 | 🟡 ${normalCount} 个一般\n`
  } else {
    comment += `**审查结果：** ✅ 未发现实质性逻辑错误或安全漏洞\n`
  }
  return comment
}

export function formatInlineComment(issue: StructuredReviewOutput['issues'][number]): string {
  let body = `审查建议：${issue.description}\n\n`
  body += `建议范围：本次代码改动。\n`
  body += `建议类别：${issue.category}。\n`
  body += `严重程度：${issue.severity}`
  return body
}

// ============================================================
// 主入口
// ============================================================

export async function writeReviewToMR(
  config: GitLabConfig,
  input: ReviewInput,
  output: StructuredReviewOutput,
): Promise<{ summaryOk: number; inlineOk: number; inlineFailed: number }> {
  let summaryOk = 0, inlineOk = 0, inlineFailed = 0

  // 获取 MR 的 commit SHA
  let baseSha = '', headSha = '', startSha = ''
  try {
    const mrUrl = `${config.baseUrl}/api/v4/projects/${config.projectId}/merge_requests/${config.mergeRequestIid}`
    const mrRes = await fetch(mrUrl, { headers: { 'PRIVATE-TOKEN': config.accessToken } })
    if (mrRes.ok) {
      const mrData = (await mrRes.json()) as { diff_refs?: { base_sha?: string; head_sha?: string; start_sha?: string } }
      baseSha = mrData.diff_refs?.base_sha || ''
      headSha = mrData.diff_refs?.head_sha || ''
      startSha = mrData.diff_refs?.start_sha || ''
      console.log(`[GitLab] SHA: base=${baseSha.slice(0,8)} head=${headSha.slice(0,8)}`)
    }
  } catch (err) {
    console.warn(`[GitLab] 获取 SHA 失败:`, err)
  }

  // 写汇总评论
  const summaryBody = formatSummaryComment(input, output)
  if (await createMRNote(config, summaryBody)) summaryOk = 1

  // 写行内评论
  for (const issue of output.issues) {
    if (!issue.file || issue.line <= 0) continue
    const inlineBody = formatInlineComment(issue)
    if (await createInlineComment(config, issue.file, issue.line, inlineBody, baseSha, headSha, startSha)) inlineOk++
    else inlineFailed++
  }

  return { summaryOk, inlineOk, inlineFailed }
}

// ============================================================
// 兼容旧接口
// ============================================================

export function buildSummaryComment(input: ReviewInput, comments: ReviewComment[]): string {
  const highCount = comments.filter((c) => c.severity === 'High').length
  const mediumCount = comments.filter((c) => c.severity === 'Medium').length
  let summary = `## 🤖 AI Code Review 报告\n\n**仓库**: ${input.repoName}\n**分支**: ${input.sourceBranch} → ${input.targetBranch}\n**审查结果**: 🔴 ${highCount} 个严重 | 🟡 ${mediumCount} 个中等\n\n`
  if (comments.length === 0) { summary += `✅ 未发现实质性逻辑错误或安全漏洞，审查通过。\n`; return summary }
  for (const c of comments.filter((c) => c.severity === 'High')) {
    summary += `**${c.filePath}** — ${c.category}\n\n> ${c.comment}\n\n`
  }
  for (const c of comments.filter((c) => c.severity === 'Medium')) {
    summary += `**${c.filePath}** — ${c.category}\n\n> ${c.comment}\n\n`
  }
  return summary
}

export function formatComment(comment: ReviewComment): string {
  return `${comment.severity === 'High' ? '🔴' : '🟡'} **${comment.severity}** | ${comment.category}\n\n${comment.comment}\n`
}

export { createMRNote as createGitLabNote }

export async function writeCommentsToGitLab(config: GitLabConfig, comments: ReviewComment[], baseSha: string, headSha: string): Promise<{ success: number; failed: number }> {
  let success = 0, failed = 0
  for (const comment of comments) {
    if (await createMRNote(config, formatComment(comment))) success++; else failed++
    await new Promise((r) => setTimeout(r, 300))
  }
  return { success, failed }
}