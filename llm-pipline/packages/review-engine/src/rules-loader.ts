import fs from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'
import type { ReviewRulesConfig, ReviewRule } from '@review/shared'

/**
 * 团队规范加载器
 *
 * 从代码仓库根目录读取 .ai-review-rules.yml，
 * 根据变更文件路径匹配对应的规则
 */

// 默认规则配置文件路径
const DEFAULT_RULES_FILE = '.ai-review-rules.yml'

/**
 * 默认规则（当项目没有 .ai-review-rules.yml 时使用）
 */
const DEFAULT_RULES: ReviewRule[] = [
  {
    pattern: 'src/**/*.vue',
    description: '禁止在 setup 中直接修改 props 的值；复杂响应式对象必须使用 reactive 而非 ref；确保外部依赖在 onUnmounted 中正确销毁以防内存溢出',
  },
  {
    pattern: 'server/**/*.ts',
    description: '异步路由 Controller 必须包裹在统一的 catchError 高阶函数中；禁止抛出原生 Error，必须使用自定义 BusinessError 并携带状态码',
  },
  {
    pattern: 'src/views/**/*.vue',
    description: '使用 Table 组件涉及海量数据时强制开启虚拟滚动属性；禁止通过深度穿透（:deep）强行覆盖核心主题变量',
  },
  {
    pattern: '**/*.ts',
    description: '禁止使用 any 类型；函数参数和返回值必须有明确的类型注解；导出的函数/类必须有 JSDoc 注释',
  },
  {
    pattern: '**/*.vue',
    description: '组件名必须使用 PascalCase；模板中禁止使用复杂的表达式（超过 3 个操作符则提取为计算属性）',
  },
]

/**
 * 从指定路径加载 .ai-review-rules.yml
 */
export function loadRulesFile(repoRoot?: string): ReviewRulesConfig {
  const rulesPath = repoRoot
    ? path.join(repoRoot, DEFAULT_RULES_FILE)
    : DEFAULT_RULES_FILE

  try {
    const content = fs.readFileSync(rulesPath, 'utf-8')
    // 限制 YAML schema 防止原型污染
    const parsed = parse(content, { schema: 'core' }) as ReviewRulesConfig
    return parsed
  } catch {
    // 文件不存在，使用默认规则
    return {
      version: '1.0.0',
      rules: DEFAULT_RULES,
    }
  }
}

/**
 * 根据文件路径匹配适用的规则
 */
export function matchRulesForFile(filePath: string, rules: ReviewRule[]): ReviewRule[] {
  return rules.filter((rule) => {
    // 将 glob pattern 转为正则
    const regex = globToRegex(rule.pattern)
    return regex.test(filePath)
  })
}

/**
 * 将 Glob Pattern 转为正则表达式
 */
function globToRegex(pattern: string): RegExp {
  // 先对非通配符字符做转义，防止 ReDoS
  let regexStr = '^'
  let i = 0

  while (i < pattern.length) {
    const char = pattern[i]

    if (char === '*') {
      // ** 匹配任意层级目录
      if (pattern[i + 1] === '*') {
        regexStr += '.*'
        i++ // 跳过下一个 *
        if (pattern[i + 1] === '/') i++
      } else {
        // 单 * 匹配非路径分隔符
        regexStr += '[^/]*'
      }
    } else if (char === '?') {
      regexStr += '[^/]'
    } else {
      // 对正则特殊字符做转义
      regexStr += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
    i++
  }

  regexStr += '$'
  return new RegExp(regexStr, 'i')
}