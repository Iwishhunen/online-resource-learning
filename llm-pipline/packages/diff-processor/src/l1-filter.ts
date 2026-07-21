import type { FilteredFile, FileDiff } from '@review/shared'

/**
 * L1 前置粗筛
 *
 * 职责：
 * - 黑名单文件直接丢弃（lockfile、图片、dist 等）
 * - 配置文件降级为自然语言提示
 * - 其余文件标记为 full_review 进入下一阶段
 */

// 黑名单：这些文件/目录直接丢弃，不进入后续流程
const BLACKLIST_PATTERNS = [
  /pnpm-lock\.yaml$/,
  /yarn\.lock$/,
  /package-lock\.json$/,
  /\.(png|jpg|jpeg|gif|svg|ico|webp|bmp|woff2?|eot|ttf|otf)$/i,
  /\/dist\//,
  /\/node_modules\//,
  /\/\.next\//,
  /\/build\//,
  /\/coverage\//,
  /\/\.git\//,
  /\/\.cache\//,
  /\/\.turbo\//,
  /\/\.nyc_output\//,
  /\/changelog/i,
  /\/license/i,
  /\.min\.(js|css)$/,
]

// 降级文件：仅提取关键信息，不走完整审查
const DOWNGRADE_PATTERNS: Array<{
  pattern: RegExp
  hint: (file: FileDiff) => string
}> = [
  {
    pattern: /package\.json$/,
    hint: (file) => {
      const deps = extractDependencies(file.newContent || '')
      return deps.length > 0
        ? `⚠️ 检测到新增依赖 [${deps.join(', ')}]，请评估安全与首屏加载风险`
        : `⚠️ package.json 有变更（非依赖字段），建议关注`
    },
  },
  {
    pattern: /\.(yml|yaml)$/,
    hint: () => `⚠️ CI/CD 配置文件变更，请检查流水线是否受影响`,
  },
  {
    pattern: /\.env/,
    hint: () => `⚠️ 环境变量文件变更，请确认不包含敏感信息泄露`,
  },
  {
    pattern: /Dockerfile/,
    hint: () => `⚠️ Docker 配置变更，请检查基础镜像和构建步骤`,
  },
]

/**
 * 从 package.json 内容中提取新增的依赖项
 * 通过对比新旧内容的 dependencies 字段
 */
function extractDependencies(content: string): string[] {
  try {
    const parsed = JSON.parse(content)
    return Object.keys(parsed.dependencies || {})
  } catch {
    return []
  }
}

/**
 * 判断文件是否匹配黑名单
 */
function isBlacklisted(filePath: string): boolean {
  return BLACKLIST_PATTERNS.some((p) => p.test(filePath))
}

/**
 * 判断文件是否需要降级处理
 */
function getDowngradeRule(file: FileDiff): (typeof DOWNGRADE_PATTERNS)[number] | null {
  return DOWNGRADE_PATTERNS.find((r) => r.pattern.test(file.filePath)) || null
}

/**
 * L1 主入口：过滤文件列表
 */
export function filterFiles(files: FileDiff[]): FilteredFile[] {
  return files.map((file) => {
    // 黑名单检查
    if (isBlacklisted(file.filePath)) {
      return {
        filePath: file.filePath,
        extension: file.extension,
        strategy: 'discarded',
        oldContent: null,
        newContent: null,
        status: file.status,
      }
    }

    // 降级检查
    const downgradeRule = getDowngradeRule(file)
    if (downgradeRule) {
      return {
        filePath: file.filePath,
        extension: file.extension,
        strategy: 'config_downgrade',
        configHint: downgradeRule.hint(file),
        oldContent: file.oldContent,
        newContent: file.newContent,
        oldBlobHash: file.oldBlobHash,
        newBlobHash: file.newBlobHash,
        status: file.status,
      }
    }

    // 正常审查
    return {
      filePath: file.filePath,
      extension: file.extension,
      strategy: 'full_review',
      oldContent: file.oldContent,
      newContent: file.newContent,
      oldBlobHash: file.oldBlobHash,
      newBlobHash: file.newBlobHash,
      status: file.status,
    }
  })
}

/**
 * 获取统计信息
 */
export function getFilterStats(filteredFiles: FilteredFile[]): {
  total: number
  discarded: number
  downgraded: number
  reviewed: number
} {
  const total = filteredFiles.length
  const discarded = filteredFiles.filter((f) => f.strategy === 'discarded').length
  const downgraded = filteredFiles.filter((f) => f.strategy === 'config_downgrade').length
  const reviewed = filteredFiles.filter((f) => f.strategy === 'full_review').length

  return { total, discarded, downgraded, reviewed }
}