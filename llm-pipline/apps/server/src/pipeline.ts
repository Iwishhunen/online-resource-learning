import type {
  PipelineContext,
  ReviewInput,
  FileDiff,
  ReviewComment,
  ReviewPayload,
  SkeletonPayload,
} from '@review/shared'
import { filterFiles, getFilterStats, dehydrateFiles, getDehydrateStats, clusterChanges, determineChangeIntensity, determineTier, calculateTotalTokens, buildReviewPayload, buildSkeletonPayload, getTierPromptInstruction } from '@review/diff-processor'
import { enhanceContext } from '@review/context-enhancer'
import { loadRulesFile, matchRulesForFile, buildMasterPrompt, validateStructuredOutput, reviewWithLLM } from '@review/review-engine'
import type { StructuredReviewOutput } from '@review/review-engine'
import { writeReviewToMR, buildSummaryComment, formatSummaryComment, formatInlineComment } from '@review/result-writer'
import { saveReviewRecord } from './storage.js'

/**
 * Pipeline 串联器
 *
 * 将 L1 → L2 → L3 → L4 → LLM → 回写 串联为完整流程
 */
export async function runPipeline(input: ReviewInput): Promise<{
  context: PipelineContext
  stats: Record<string, any>
}> {
  const startTime = Date.now()
  const context: PipelineContext = {
    input,
    dispatchTier: 1, // 默认 1 阶
  }

  console.log(`\n========== AI Code Review Pipeline ==========`)
  console.log(`仓库: ${input.repoName}`)
  console.log(`分支: ${input.sourceBranch} → ${input.targetBranch}`)
  console.log(`提交: ${input.commitMessage}`)
  console.log(`文件数: ${input.files.length}`)
  console.log(`============================================\n`)

  // ============================================================
  // Step 1: L1 前置粗筛
  // ============================================================
  console.log(`[Step 1/6] L1 前置粗筛...`)
  const filteredFiles = filterFiles(input.files)
  context.filteredFiles = filteredFiles
  const l1Stats = getFilterStats(filteredFiles)
  console.log(`  → 总文件: ${l1Stats.total}, 丢弃: ${l1Stats.discarded}, 降级: ${l1Stats.downgraded}, 审查: ${l1Stats.reviewed}`)

  // ============================================================
  // Step 2: L2 核心脱水
  // ============================================================
  console.log(`[Step 2/6] L2 核心脱水...`)
  const dehydratedFiles = dehydrateFiles(filteredFiles)
  context.dehydratedFiles = dehydratedFiles
  const l2Stats = getDehydrateStats(dehydratedFiles)
  console.log(`  → 总文件: ${l2Stats.total}, 未变更(0 Token): ${l2Stats.unchanged}, AST 操作: ${l2Stats.withAstActions}, Vue 分析: ${l2Stats.withVueAnalysis}`)

  // ============================================================
  // Step 3: L3 语义聚类
  // ============================================================
  console.log(`[Step 3/6] L3 语义聚类...`)
  const batchContext = clusterChanges(dehydratedFiles, input.commitMessage)
  context.batchContext = batchContext
  const changeIntensity = determineChangeIntensity(dehydratedFiles, batchContext)
  console.log(`  → 变更强度: ${changeIntensity}`)
  if (batchContext.aggregatedPatterns.length > 0) {
    console.log(`  → 检测到模式: ${batchContext.aggregatedPatterns.join(', ')}`)
  }
  console.log(`  → 开发者意图: ${batchContext.developerProvidedIntent}`)

  // ============================================================
  // Step 4: 上下文增强
  // ============================================================
  console.log(`[Step 4/6] 上下文增强...`)
  const { overallRisk, truncatedContext } = await enhanceContext(input.files, input.commitMessage)
  context.contextSnippets = []
  console.log(`  → 风险等级: ${overallRisk}`)
  if (truncatedContext) {
    console.log(`  → 已注入上下文片段`)
  }

  // ============================================================
  // Step 5: L4 动态分发 + 审查引擎
  // ============================================================
  console.log(`[Step 5/6] L4 动态分发 + 审查引擎...`)

  // 计算 Token
  const totalTokens = calculateTotalTokens(dehydratedFiles)
  const tier = determineTier(totalTokens)
  context.dispatchTier = tier
  console.log(`  → 预估 Token: ${totalTokens}, 分发等级: ${tier} 阶`)

  // 构建 Payload
  let reviewPayload: ReviewPayload | SkeletonPayload
  if (tier === 3) {
    reviewPayload = buildSkeletonPayload(input.repoName, dehydratedFiles)
  } else {
    reviewPayload = buildReviewPayload(
      input.repoName,
      input.sourceBranch,
      input.targetBranch,
      input.commitMessage,
      dehydratedFiles,
      batchContext,
      changeIntensity,
    )
  }
  context.reviewPayload = reviewPayload

  // 加载团队规范
  const rulesConfig = loadRulesFile()
  const allActiveRules = new Set<ReviewRule>()
  for (const file of dehydratedFiles) {
    const matched = matchRulesForFile(file.filePath, rulesConfig.rules)
    matched.forEach((r) => allActiveRules.add(r))
  }
  context.activeRules = Array.from(allActiveRules)

  // 构建 Master Prompt
  const tierInstruction = getTierPromptInstruction(tier)
  const systemPrompt = buildMasterPrompt({
    tier,
    riskLevel: overallRisk,
    contextSnippets: truncatedContext,
    activeRules: context.activeRules,
    reviewPayload,
    tierInstruction,
  })

  console.log(`  → Master Prompt 长度: ${systemPrompt.length} 字符`)

  // 调用 LLM
  console.log(`[Step 5/6] 调用 LLM 进行审查...`)
  const rawOutput = await reviewWithLLM(systemPrompt)
  const structuredOutput = validateStructuredOutput(rawOutput)
  if (!structuredOutput) {
    console.log(`  → LLM 输出解析失败，回退到旧格式`)
  }
  const reviewOutput = structuredOutput || { summary: '解析失败', fileChanges: [], issues: [] }
  context.reviewComments = []
  console.log(`  → 审查结果: ${reviewOutput.issues.length} 条问题`)

  // ============================================================
  // Step 6: 结果回写（GitLab MR）
  // ============================================================
  if (input.mergeRequestIid && input.projectId) {
    console.log(`[Step 6/6] 回写 GitLab MR...`)

    const gitlabConfig = {
      baseUrl: process.env.GITLAB_URL || 'https://gitlab.com',
      accessToken: process.env.GITLAB_TOKEN || '',
      projectId: input.projectId,
      mergeRequestIid: input.mergeRequestIid,
    }

    // 按 GitLab AI Review 格式回写：汇总评论 + 行内评论
    const { summaryOk, inlineOk, inlineFailed } = await writeReviewToMR(
      gitlabConfig,
      input,
      reviewOutput,
    )

    console.log(`  → 汇总评论: ${summaryOk > 0 ? '成功' : '跳过'}`)
    console.log(`  → 行内评论: ${inlineOk} 成功, ${inlineFailed} 失败`)
  } else {
    console.log(`[Step 6/6] 跳过回写：缺少 MR 信息`)
  }

  // ============================================================
  // 完成
  // ============================================================
  const elapsed = Date.now() - startTime
  console.log(`\n========== Pipeline 完成 (${elapsed}ms) ==========`)
  console.log(`结果: ${reviewOutput.issues.length} 条审查问题`)
  console.log(`============================================\n`)

  // 持久化保存审查结果
  saveReviewRecord({
    input,
    comments: reviewOutput.issues.map((i) => ({
      filePath: i.file,
      line: i.line,
      severity: (i.severity === '严重' ? 'High' : 'Medium') as 'High' | 'Medium',
      category: i.category as ReviewComment['category'],
      comment: i.description,
      suggestionCode: i.suggestion || '',
    })),
    stats: {
      totalFiles: l1Stats.total,
      reviewedFiles: l1Stats.reviewed,
      discardedFiles: l1Stats.discarded,
      elapsed,
    },
  })

  return {
    context,
    stats: {
      elapsed,
      l1: l1Stats,
      l2: l2Stats,
      changeIntensity,
      dispatchTier: tier,
      totalTokens,
      reviewCount: reviewOutput.issues.length,
    },
  }
}

import type { ReviewRule } from '@review/shared'
