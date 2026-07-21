import type { FileDiff, RiskLevel, ContextSnippet } from '@review/shared'

/**
 * 上下文增强模块
 *
 * 解决 Monorepo 下底层包变更引发上游应用级联风险的问题，
 * 在有限 Token 内让 AI 获得精准的跨包影响上下文。
 *
 * 流程：包变更 → 风险定级 → 宏观拓扑锁定 → 微观调用点射 → 上下文截断 → 注入 Prompt
 */

// ============================================================
// 风险路径模式
// ============================================================

/** 高风险路径模式（底层包，变更可能影响大量上游） */
const HIGH_RISK_PATTERNS = [
  /^packages\/(util|utils|shared|common|core|base|lib|request|http|api|types)/,
  /^packages\/.*\/(index|types)\.[jt]sx?$/,
  /^packages\/.*\/src\/(index|types)\.[jt]sx?$/,
]

/** 低风险路径模式（接口层、视图层，影响范围有限） */
const LOW_RISK_PATTERNS = [
  /^packages\/client-api/,
  /^packages\/.*\/hooks/,
  /^packages\/.*\/components/,
  /^apps\/.*\/src\/views/,
  /^apps\/.*\/src\/pages/,
  /\.test\./,
  /\.spec\./,
  /\.stories\./,
  /^docs\//,
]

// ============================================================
// 风险定级
// ============================================================

/**
 * 根据变更路径判断追踪深度
 */
export function gradeRisk(filePath: string): RiskLevel {
  // 高风险优先判断
  for (const pattern of HIGH_RISK_PATTERNS) {
    if (pattern.test(filePath)) {
      return 'High'
    }
  }

  // 低风险判断
  for (const pattern of LOW_RISK_PATTERNS) {
    if (pattern.test(filePath)) {
      return 'Low'
    }
  }

  // 默认：保守地视为高风险
  return 'High'
}

/**
 * 判断整个 MR 的总体风险等级
 */
export function determineOverallRisk(files: FileDiff[]): RiskLevel {
  for (const file of files) {
    if (gradeRisk(file.filePath) === 'High') {
      return 'High'
    }
  }
  return 'Low'
}

// ============================================================
// 宏观拓扑锁定
// ============================================================

/**
 * 获取依赖该包的上游工作空间列表
 *
 * 实际运行时通过子进程执行：
 *   pnpm ls --depth 0 --filter ...{changed-package}
 *
 * 当前为模拟实现，在真实环境中替换为子进程调用
 */
export async function getUpstreamPackages(changedPackage: string): Promise<string[]> {
  // 简化实现：从包名推断上游依赖
  // 完整实现应调用 pnpm ls 命令
  const mockUpstreams: Record<string, string[]> = {
    'packages/util': ['apps/frontend', 'apps/admin', 'apps/server'],
    'packages/request': ['apps/frontend', 'apps/admin', 'packages/util'],
    'packages/types': ['packages/util', 'packages/request', 'apps/frontend', 'apps/admin'],
    'packages/shared': ['apps/frontend', 'apps/admin', 'apps/server', 'packages/util'],
    'packages/core': ['apps/frontend', 'apps/admin', 'packages/util', 'packages/request'],
  }

  return mockUpstreams[changedPackage] || []
}

// ============================================================
// 微观调用点射
// ============================================================

/**
 * 在上游应用中定位具体调用点
 *
 * 实际运行时通过 ripgrep (rg) 快速定位：
 *   rg -l "symbolName" --type ts upstream-dir/
 *
 * 当前为简化实现
 */
export function findCallSites(
  symbolName: string,
  upstreamPackages: string[],
): ContextSnippet[] {
  const snippets: ContextSnippet[] = []

  for (const pkg of upstreamPackages) {
    // 模拟调用点发现
    // 完整实现：rg 搜索 + AST 解析提取最小闭环
    snippets.push({
      filePath: `${pkg}/src/usage.ts`,
      symbolName,
      snippet: `// 调用点: ${symbolName} 在 ${pkg} 中被引用\n// 需运行 ripgrep 获取精确代码片段`,
      packageName: pkg,
    })
  }

  return snippets
}

// ============================================================
// 上下文深度截断
// ============================================================

/**
 * 截断上下文：只提取最小闭环逻辑块
 *
 * 不整文件抓取，只提取包含调用的函数体、watch 回调等
 */
export function truncateContext(snippets: ContextSnippet[], maxChars: number = 2000): string {
  let result = ''
  let totalChars = 0

  for (const snippet of snippets) {
    const entry = `\n[${snippet.packageName}] ${snippet.filePath}:\n${snippet.snippet}\n`

    if (totalChars + entry.length > maxChars) {
      // 超出限制，截断并标记
      const remaining = maxChars - totalChars
      if (remaining > 50) {
        result += entry.slice(0, remaining) + '\n... (truncated)'
      }
      break
    }

    result += entry
    totalChars += entry.length
  }

  return result
}

// ============================================================
// 主入口
// ============================================================

/**
 * 上下文增强主入口
 */
export async function enhanceContext(
  files: FileDiff[],
  commitMessage: string,
): Promise<{
  overallRisk: RiskLevel
  contextSnippets: ContextSnippet[]
  truncatedContext: string
}> {
  const overallRisk = determineOverallRisk(files)
  const allSnippets: ContextSnippet[] = []

  // 仅高风险文件触发上下文检索
  if (overallRisk === 'High') {
    const highRiskFiles = files.filter((f) => gradeRisk(f.filePath) === 'High')

    for (const file of highRiskFiles) {
      // 提取变更的包名（取前两级目录）
      const parts = file.filePath.split('/')
      const changedPackage = parts.slice(0, 2).join('/')

      // 宏观拓扑锁定
      const upstreamPkgs = await getUpstreamPackages(changedPackage)

      // 微观调用点射（从文件名推断可能的符号名）
      const fileName = file.filePath.split('/').pop()?.replace(/\.[jt]sx?$/, '') || ''
      const snippets = findCallSites(fileName, upstreamPkgs)
      allSnippets.push(...snippets)
    }
  }

  // 上下文截断
  const truncatedContext = truncateContext(allSnippets)

  return {
    overallRisk,
    contextSnippets: allSnippets,
    truncatedContext,
  }
}