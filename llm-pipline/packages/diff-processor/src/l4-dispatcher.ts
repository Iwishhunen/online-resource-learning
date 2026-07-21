import type { DehydratedFile, DispatchTier, ReviewPayload, SkeletonPayload, BatchContext } from '@review/shared'

/**
 * L4 三阶动态阈值分发
 *
 * 摒弃"一刀切"的 8000 Token 限制，根据 Token 量选择不同处理策略：
 * - 1 阶 (< 8K)：全量透视，逐行细粒度审查
 * - 2 阶 (8K~50K)：流式摘要模式，先宏观再微观
 * - 3 阶 (> 50K)：骨架降级，仅保留接口签名 + 依赖拓扑
 */

// 阈值定义
const TIER_1_MAX = 8_000   // 1 阶上限
const TIER_2_MAX = 50_000  // 2 阶上限

/**
 * 估算 Token 数（简化版）
 *
 * 完整版应使用 tiktoken 库进行 BPE 精确计数。
 * 当前实现：按英文 4 字符/token、中文 1.5 字符/token 估算
 */
export function estimateTokenCount(text: string): number {
  let count = 0
  for (const char of text) {
    // 中文字符范围
    if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(char)) {
      count += 1.5
    } else {
      count += 0.25 // 约 4 字符/token
    }
  }
  return Math.ceil(count)
}

/**
 * 计算脱水文件的总 Token 消耗
 */
export function calculateTotalTokens(dehydratedFiles: DehydratedFile[]): number {
  let total = 0

  for (const file of dehydratedFiles) {
    // AST 操作序列化
    if (file.astActions) {
      total += estimateTokenCount(JSON.stringify(file.astActions))
    }

    // Vue 分析结果
    if (file.vueAnalysis) {
      total += estimateTokenCount(JSON.stringify(file.vueAnalysis))
    }
  }

  return total
}

/**
 * 确定分发等级
 */
export function determineTier(totalTokens: number): DispatchTier {
  if (totalTokens <= TIER_1_MAX) return 1
  if (totalTokens <= TIER_2_MAX) return 2
  return 3
}

/**
 * 构建 1 阶和 2 阶的 Review Payload（全量语义操作流）
 */
export function buildReviewPayload(
  repoName: string,
  sourceBranch: string,
  targetBranch: string,
  commitMessage: string,
  dehydratedFiles: DehydratedFile[],
  batchContext: BatchContext,
  changeIntensity: 'LARGE_SCALE_REFACTOR' | 'DAILY_PATCH',
): ReviewPayload {
  const totalSemanticActions = dehydratedFiles.reduce((sum, f) => {
    const astCount = f.astActions?.length || 0
    const vueCount = f.vueAnalysis?.scriptActions?.length || 0
    return sum + astCount + vueCount
  }, 0)

  return {
    metadata: {
      repoName,
      sourceBranch,
      targetBranch,
      totalFilesChanged: dehydratedFiles.length,
      totalSemanticActions,
      changeIntensity,
    },
    batchContext,
    fileChanges: dehydratedFiles,
  }
}

/**
 * 构建 3 阶的 Skeleton Payload（依赖骨架降级模式）
 *
 * 清空函数体，仅保留 Interface、Type、Exported Function 签名
 */
export function buildSkeletonPayload(
  repoName: string,
  dehydratedFiles: DehydratedFile[],
): SkeletonPayload {
  const exportedSymbols: SkeletonPayload['exportedSymbols'] = []

  for (const file of dehydratedFiles) {
    const actions = file.astActions || []
    for (const action of actions) {
      if (['Interface', 'Type', 'Class'].includes(action.symbolKind)) {
        exportedSymbols.push({
          symbolName: action.symbolName,
          symbolKind: action.symbolKind as 'Interface' | 'Type' | 'ExportedFunction' | 'Class',
          fullSignature: action.signatureAfter || action.signatureBefore,
        })
      }
    }
  }

  // 构建依赖图（简化版）
  const nodes = dehydratedFiles.map((f) => f.filePath)
  const edges: SkeletonPayload['dependencyGraph']['edges'] = []

  // 简单实现：检测 import 语句建立边
  // 完整版应使用 TypeScript Compiler API 做精确的依赖分析
  // 当前只做占位

  return {
    metadata: {
      repoName,
      triggerReason: 'EPIC_REFACTOR_EXCEED_50K',
      totalExportsScanned: exportedSymbols.length,
    },
    exportedSymbols,
    dependencyGraph: {
      nodes,
      edges,
      circularDependenciesDetected: [],
    },
  }
}

/**
 * 获取分发等级对应的 System Prompt 覆盖指令
 */
export function getTierPromptInstruction(tier: DispatchTier): string {
  switch (tier) {
    case 1:
      return '标准审查指令：逐行细粒度审查，关注代码质量、安全性和边界条件'
    case 2:
      return '先输出宏观架构评估，再列出具体边界条件/安全缺陷，最后给出改进建议'
    case 3:
      return '重点审查接口签名变更引发的级联爆炸风险，忽略函数体实现细节'
  }
}