import { get_encoding } from 'tiktoken'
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
const TIER_1_MAX = 8_000
const TIER_2_MAX = 50_000

/**
 * 基于 tiktoken BPE 分词器精确计算 Token 数
 * 使用 cl100k_base 编码（与 GPT-4 / DeepSeek 一致）
 */
const enc = get_encoding('cl100k_base')

export function estimateTokenCount(text: string): number {
  return enc.encode(text).length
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

  // 构建依赖图：通过 import 语句检测文件间依赖
  const nodes = dehydratedFiles.map((f) => f.filePath)
  const edges: SkeletonPayload['dependencyGraph']['edges'] = []
  const circularDeps: Array<[string, string]> = []

  // 遍历每个文件的 AST 操作，提取 import 依赖
  for (const file of dehydratedFiles) {
    const actions = file.astActions || []
    for (const action of actions) {
      // 从 signature 中提取 import 引用
      const sigText = action.signatureAfter || action.signatureBefore
      const importMatches = sigText.matchAll(/from\s+['"]([^'"]+)['"]/g)
      for (const match of importMatches) {
        const imported = match[1]
        // 找到本地文件引用（非 node_modules）
        if (imported.startsWith('.')) {
          // 将相对路径转为文件路径
          const dir = file.filePath.split('/').slice(0, -1).join('/')
          const resolvedPath = resolveImportPath(dir, imported)
          if (resolvedPath && nodes.includes(resolvedPath)) {
            edges.push({
              from: file.filePath,
              to: resolvedPath,
              importedNames: [action.symbolName],
            })
          }
        }
      }
    }
  }

  // 环检测：检查是否有互相依赖
  const edgeSet = new Set(edges.map((e) => `${e.from}->${e.to}`))
  for (const edge of edges) {
    if (edgeSet.has(`${edge.to}->${edge.from}`)) {
      circularDeps.push([edge.from, edge.to])
    }
  }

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
      circularDependenciesDetected: circularDeps,
    },
  }
}

/**
 * 解析相对导入路径为文件路径
 */
function resolveImportPath(dir: string, importPath: string): string {
  // 处理 ./ 和 ../
  const parts = dir ? dir.split('/') : []
  const importParts = importPath.split('/')

  for (const part of importParts) {
    if (part === '.') continue
    if (part === '..') {
      parts.pop()
    } else {
      parts.push(part)
    }
  }

  // 尝试常见扩展名
  const basePath = parts.join('/')
  const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.vue']
  for (const ext of extensions) {
    const candidate = `${basePath}${ext}`
    return candidate
  }
  return basePath
}

/**
 * 获取分发等级对应的 System Prompt 覆盖指令
 */
export function getTierPromptInstruction(tier: DispatchTier): string {
  switch (tier) {
    case 1:
      return '标准审查模式：逐行细粒度审查，关注代码质量、安全性和边界条件，报告所有发现的缺陷。'
    case 2:
      return '流式摘要模式：先输出宏观架构评估，再列出具体边界条件/安全缺陷，最后给出改进建议。'
    case 3:
      return '骨架降级模式：重点审查接口签名变更引发的级联爆炸风险，忽略函数体实现细节。'
  }
}