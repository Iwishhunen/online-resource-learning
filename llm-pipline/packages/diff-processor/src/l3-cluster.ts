import type { DehydratedFile, BatchContext, ChangeIntensity } from '@review/shared'

/**
 * L3 语义聚类
 *
 * 职责：当检测到大规模变更时，将扁平操作流升维为"人类可读的变更意图"
 *
 * 聚类策略：
 * 1. 批量重命名识别 — 编辑距离（Levenshtein Distance）
 * 2. 模块级手术识别 — 路径前缀统计
 * 3. Commit Message 意图提取 — 关键词/正则匹配
 */

// ============================================================
// 辅助函数
// ============================================================

/**
 * 计算 Levenshtein 编辑距离
 */
function levenshteinDistance(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0))

  for (let i = 0; i <= m; i++) dp[i][0] = i
  for (let j = 0; j <= n; j++) dp[0][j] = j

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : Math.min(dp[i - 1][j - 1], dp[i][j - 1], dp[i - 1][j]) + 1
    }
  }

  return dp[m][n]
}

/**
 * 提取公共路径前缀
 */
function commonPrefix(paths: string[]): string {
  if (paths.length === 0) return ''
  const parts = paths.map((p) => p.split('/'))
  let common = parts[0]
  for (let i = 1; i < parts.length; i++) {
    const current = parts[i]
    const minLen = Math.min(common.length, current.length)
    let j = 0
    while (j < minLen && common[j] === current[j]) j++
    common = common.slice(0, j)
  }
  return common.join('/')
}

// ============================================================
// 聚类策略
// ============================================================

/**
 * 识别批量重命名模式
 *
 * 如果多个符号名成对出现且编辑距离较小（如 get* → fetch*），
 * 识别为批量重命名
 */
function detectBatchRename(dehydratedFiles: DehydratedFile[]): string[] {
  const patterns: string[] = []

  // 收集所有涉及重命名的操作
  const renames: Array<{ before: string; after: string }> = []

  for (const file of dehydratedFiles) {
    const actions = file.astActions || []
    for (const action of actions) {
      if (action.actionType === 'MOVE_SYMBOL') {
        // 提取移动前后的符号名
        const before = action.signatureBefore.split('(')[0].trim()
        const after = action.signatureAfter.split('(')[0].trim()
        renames.push({ before, after })
      }
    }
  }

  // 检测"get* → fetch*" 这类批量模式
  if (renames.length >= 3) {
    // 提取前缀模式
    const prefixChanges = new Map<string, Set<string>>()
    for (const { before, after } of renames) {
      // 检查是否只有前缀不同
      const dist = levenshteinDistance(before, after)
      if (dist > 0 && dist <= 3) {
        // 提取不同的部分
        for (let i = 0; i < Math.min(before.length, after.length); i++) {
          if (before[i] !== after[i]) {
            const prefix = before.slice(0, i)
            const oldSuffix = before.slice(i)
            const newSuffix = after.slice(i)
            if (!prefixChanges.has(prefix)) {
              prefixChanges.set(prefix, new Set())
            }
            prefixChanges.get(prefix)!.add(`"${oldSuffix}" → "${newSuffix}"`)
            break
          }
        }
      }
    }

    for (const [prefix, changes] of prefixChanges) {
      if (changes.size >= 3) {
        patterns.push(`[Pattern] "${prefix}*" renamed across ${changes.size} symbols`)
      }
    }
  }

  return patterns
}

/**
 * 识别模块级手术
 *
 * 统计受影响文件路径前缀，找出被集中修改的模块
 */
function detectModuleSurgery(dehydratedFiles: DehydratedFile[]): string[] {
  const patterns: string[] = []

  // 按目录前缀分组
  const dirGroups = new Map<string, number>()
  for (const file of dehydratedFiles) {
    const dir = file.filePath.split('/').slice(0, -1).join('/')
    if (dir) {
      dirGroups.set(dir, (dirGroups.get(dir) || 0) + 1)
    }
  }

  // 找出被大量修改的目录
  const threshold = Math.max(3, Math.floor(dehydratedFiles.length / 4))
  for (const [dir, count] of dirGroups) {
    if (count >= threshold) {
      patterns.push(`[Module] Entire "${dir}" directory restructured (${count} files)`)
    }
  }

  return patterns
}

/**
 * 从 Commit Message 提取开发者意图
 */
function extractCommitIntent(commitMessage: string): string {
  // 常见语义化提交前缀
  const patterns: Array<{ regex: RegExp; intent: string }> = [
    { regex: /^refactor/i, intent: 'refactor: 代码重构，无功能变更' },
    { regex: /^feat|^feature/i, intent: 'feat: 新增功能' },
    { regex: /^fix/i, intent: 'fix: 修复 Bug' },
    { regex: /^migrate/i, intent: 'migrate: 框架/技术迁移' },
    { regex: /^chore/i, intent: 'chore: 工程化维护' },
    { regex: /^docs/i, intent: 'docs: 文档变更' },
    { regex: /^style/i, intent: 'style: 代码格式化' },
    { regex: /^perf/i, intent: 'perf: 性能优化' },
    { regex: /^test/i, intent: 'test: 测试相关' },
    { regex: /^build/i, intent: 'build: 构建系统变更' },
    { regex: /^ci/i, intent: 'ci: CI/CD 配置变更' },
  ]

  for (const { regex, intent } of patterns) {
    if (regex.test(commitMessage)) {
      return intent
    }
  }

  // 未匹配到已知模式，返回原始消息的前 50 字
  return commitMessage.slice(0, 50)
}

// ============================================================
// 主入口
// ============================================================

/**
 * 判断是否属于大规模变更
 */
export function isLargeScaleChange(dehydratedFiles: DehydratedFile[]): boolean {
  const totalActions = dehydratedFiles.reduce((sum, f) => {
    const astCount = f.astActions?.length || 0
    const vueCount = f.vueAnalysis?.scriptActions?.length || 0
    return sum + astCount + vueCount
  }, 0)

  return dehydratedFiles.length > 20 || totalActions > 50
}

/**
 * L3 主入口：语义聚类
 */
export function clusterChanges(
  dehydratedFiles: DehydratedFile[],
  commitMessage: string,
): BatchContext {
  const aggregatedPatterns: string[] = []

  // 批量重命名识别
  const renamePatterns = detectBatchRename(dehydratedFiles)
  aggregatedPatterns.push(...renamePatterns)

  // 模块级手术识别
  const modulePatterns = detectModuleSurgery(dehydratedFiles)
  aggregatedPatterns.push(...modulePatterns)

  // Commit Message 意图提取
  const developerIntent = extractCommitIntent(commitMessage)

  // 风险聚焦
  const breakingChanges = dehydratedFiles.filter((f) => {
    const actions = f.astActions || []
    return actions.some((a) => a.isBreakingCandidate)
  })

  const riskFocus = breakingChanges.length > 0
    ? `🔴 高危 - 检测到 ${breakingChanges.length} 个破坏性变更候选，涉及 ${breakingChanges.map((f) => f.filePath).join(', ')}`
    : '🟢 低风险 - 未检测到破坏性变更'

  return {
    aggregatedPatterns,
    developerProvidedIntent: developerIntent,
    riskFocus,
  }
}

/**
 * 判断变更强度
 */
export function determineChangeIntensity(
  dehydratedFiles: DehydratedFile[],
  batchContext: BatchContext,
): ChangeIntensity {
  if (isLargeScaleChange(dehydratedFiles)) {
    return 'LARGE_SCALE_REFACTOR'
  }

  // 批量重命名也视为大规模重构
  if (batchContext.aggregatedPatterns.length > 0) {
    return 'LARGE_SCALE_REFACTOR'
  }

  return 'DAILY_PATCH'
}