import type { ReviewComment, ReviewInput } from '@review/shared'

/**
 * 结果回写模块
 *
 * 将审查结果以 GitLab MR Inline Comment 的形式回写到 Merge Request
 *
 * 后续通过 APIHub 连接器接入 GitLab API
 */

// ============================================================
// GitLab API 配置
// ============================================================

interface GitLabConfig {
  /** GitLab 实例地址 */
  baseUrl: string
  /** 个人访问 Token */
  accessToken: string
  /** 项目 ID */
  projectId: number
  /** MR IID */
  mergeRequestIid: number
}

// ============================================================
// GitLab 评论 API
// ============================================================

/**
 * 创建 GitLab MR 的 Inline Comment
 *
 * GitLab API:
 *   POST /projects/:id/merge_requests/:iid/discussions
 *   Body: { body, position: { base_sha, head_sha, start_sha, new_path, new_line, position_type: 'text' } }
 */
export async function createGitLabComment(
  config: GitLabConfig,
  comment: ReviewComment,
  baseSha: string,
  headSha: string,
): Promise<boolean> {
  try {
    // 先尝试创建行内评论（Inline Comment）
    const url = `${config.baseUrl}/api/v4/projects/${config.projectId}/merge_requests/${config.mergeRequestIid}/discussions`
    const body: Record<string, unknown> = {
      body: formatComment(comment),
    }

    // 如果有精确行号，尝试添加 position 信息
    if (comment.line > 0) {
      body.position = {
        base_sha: baseSha,
        head_sha: headSha,
        start_sha: baseSha,
        new_path: comment.filePath,
        new_line: comment.line,
        position_type: 'text',
      }
    }

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'PRIVATE-TOKEN': config.accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })

    if (!response.ok) {
      const errText = await response.text()
      // 如果行内评论失败（如缺少 line_code），回退到 MR 全局评论
      if (comment.line > 0) {
        console.log(`[GitLab] 行内评论失败，回退到全局评论: ${comment.filePath}:${comment.line}`)
        return await createGitLabNote(config, comment)
      }
      console.error(`[GitLab] 评论失败 [${response.status}]: ${errText}`)
      return false
    }

    console.log(`[GitLab] 行内评论成功: ${comment.filePath}:${comment.line}`)
    return true
  } catch (err) {
    console.error(`[GitLab] 评论异常:`, err)
    return false
  }
}

/**
 * 创建 MR 全局评论（公开接口，用于写入汇总报告）
 */
export async function createMRNote(
  config: GitLabConfig,
  body: string,
): Promise<boolean> {
  return createGitLabNote(config, body)
}

/**
 * 创建 MR 全局评论（非行内）
 */
async function createGitLabNote(
  config: GitLabConfig,
  comment: ReviewComment | string,
): Promise<boolean> {
  try {
    const url = `${config.baseUrl}/api/v4/projects/${config.projectId}/merge_requests/${config.mergeRequestIid}/notes`
    const body = typeof comment === 'string'
      ? { body: comment }
      : { body: formatComment(comment) }

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'PRIVATE-TOKEN': config.accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })

    if (!response.ok) {
      const errText = await response.text()
      console.error(`[GitLab] 全局评论失败 [${response.status}]: ${errText}`)
      return false
    }

    console.log('[GitLab] 全局评论成功')
    return true
  } catch (err) {
    console.error(`[GitLab] 全局评论异常:`, err)
    return false
  }
}

/**
 * 批量创建 GitLab MR 评论
 */
export async function writeCommentsToGitLab(
  config: GitLabConfig,
  comments: ReviewComment[],
  baseSha: string,
  headSha: string,
): Promise<{ success: number; failed: number }> {
  let success = 0
  let failed = 0

  for (const comment of comments) {
    try {
      // 通过 APIHub 连接器调用
      // 详见 apihub-management skill 的接入指南
      const ok = await createGitLabComment(config, comment, baseSha, headSha)
      if (ok) success++
      else failed++
    } catch (err) {
      console.error(`[GitLab] 评论失败 [${comment.filePath}:${comment.line}]:`, err)
      failed++
    }

    // 添加短暂延迟，避免触发 GitLab API 限流
    await new Promise((resolve) => setTimeout(resolve, 300))
  }

  return { success, failed }
}

// ============================================================
// 通过 APIHub 连接器调用 GitLab
// ============================================================

/**
 * 使用 APIHub 连接器创建 GitLab 评论
 *
 * 前提：已通过 apihub-management skill 创建了 GitLab 连接器
 *
 * 后续实现：
 * 1. 通过 apihub-cli 的 call 命令调用 GitLab API
 * 2. 或直接调用 APIHub 的管理 API
 */
export async function writeCommentsViaAPIHub(
  linkId: string,
  reviewInput: ReviewInput,
  comments: ReviewComment[],
): Promise<{ success: number; failed: number }> {
  console.log(`[APIHub] 使用连接器 ${linkId} 写入评论到 MR !${reviewInput.mergeRequestIid}`)

  // 构建 GitLab API 调用
  // 通过 apihub-cli 执行：
  //   apihub-cli call <linkId> /projects/:id/merge_requests/:iid/discussions \
  //     -X POST \
  //     --data '{"body":"...","position":{...}}'

  // 当前为占位实现
  // TODO: 集成 apihub-cli 的调用

  return { success: 0, failed: 0 }
}

// ============================================================
// 评论格式化
// ============================================================

/**
 * 格式化单条评论为 GitLab 可读的 Markdown
 */
export function formatComment(comment: ReviewComment): string {
  const severityEmoji = comment.severity === 'High' ? '🔴' : '🟡'
  const categoryEmoji: Record<string, string> = {
    '并发竞争': '⚡',
    '内存泄漏': '💣',
    '边界缺失': '🧪',
    '向下兼容性': '🔗',
    '安全漏洞': '🔒',
  }

  const emoji = categoryEmoji[comment.category] || '📝'

  let body = `${severityEmoji} **${comment.severity}** | ${emoji} ${comment.category}\n\n`
  body += `${comment.comment}\n`

  if (comment.suggestionCode) {
    body += `\n\`\`\`\n${comment.suggestionCode}\n\`\`\`\n`
  }

  return body
}

/**
 * 生成审查摘要评论（作为 MR 的第一条评论）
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
  } else {
    summary += `### 问题分类\n\n`
    const categories = new Map<string, ReviewComment[]>()
    for (const c of comments) {
      const list = categories.get(c.category) || []
      list.push(c)
      categories.set(c.category, list)
    }

    for (const [category, items] of categories) {
      summary += `- **${category}**: ${items.length} 处\n`
    }
  }

  return summary
}