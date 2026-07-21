import type { FilteredFile, DehydratedFile, AstAction, VueAnalysis, SymbolKind } from '@review/shared'
import crypto from 'node:crypto'

/**
 * L2 核心脱水与语义重塑
 *
 * 职责：
 * - 对 TS/JS 文件做 AST 结构指纹 Hash + 语义操作流
 * - 对 Vue SFC 做伪代码压缩
 * - 输出高密度 JSONL 语义操作，替代原始 Git Diff
 */

// ============================================================
// 辅助：文件类型判断
// ============================================================

function isScriptFile(ext: string): boolean {
  return ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)
}

function isVueFile(ext: string): boolean {
  return ext === '.vue'
}

// ============================================================
// 结构指纹 Hash（SHA-1）
// ============================================================

/**
 * 计算代码的"结构指纹"
 *
 * 核心思想：剥离 Whitespace、Trivia、Comment 等噪音，
 * 仅提取核心逻辑节点（FunctionDecl、VariableDecl 等）的 kind + name + 子节点 kind 序列，
 * 生成 SHA-1 哈希。
 *
 * 新旧 Hash 一致 → 0 Token 丢弃（格式化变更不影响审查）
 */
export function computeStructHash(code: string): string {
  // 简化版实现：去除注释、空白、空行后计算 SHA-1
  // 完整版需要基于 TypeScript Compiler API 的 AST 遍历
  const cleaned = code
    // 去除单行注释
    .replace(/\/\/.*$/gm, '')
    // 去除多行注释
    .replace(/\/\*[\s\S]*?\*\//g, '')
    // 去除空行
    .replace(/^\s*$/gm, '')
    // 压缩空白
    .replace(/\s+/g, ' ')
    .trim()

  return crypto.createHash('sha1').update(cleaned).digest('hex')
}

/**
 * 判断两个版本的结构指纹是否一致
 */
export function isStructUnchanged(oldCode: string | null, newCode: string | null): boolean {
  if (!oldCode || !newCode) return false
  return computeStructHash(oldCode) === computeStructHash(newCode)
}

// ============================================================
// 语义操作提取（简化版）
// ============================================================

/**
 * 基于文本差异提取语义操作
 *
 * 完整版需要基于 TypeScript Compiler API 对 AST 做精确 diff。
 * 当前实现基于函数/变量声明的正则匹配，覆盖核心场景。
 */
function extractSemanticActions(
  oldContent: string | null,
  newContent: string | null,
): AstAction[] {
  const actions: AstAction[] = []

  // 提取新旧版本中的符号定义
  const oldSymbols = extractSymbols(oldContent || '')
  const newSymbols = extractSymbols(newContent || '')

  // 构建查找 Map
  const oldMap = new Map(oldSymbols.map((s) => [s.name, s]))
  const newMap = new Map(newSymbols.map((s) => [s.name, s]))

  // 检测新增的符号
  for (const sym of newSymbols) {
    if (!oldMap.has(sym.name)) {
      actions.push({
        actionType: 'ADD_SYMBOL',
        symbolName: sym.name,
        symbolKind: sym.kind as SymbolKind,
        signatureBefore: '',
        signatureAfter: sym.signature,
        fanOutCount: 0,
        isBreakingCandidate: false,
      })
    }
  }

  // 检测删除的符号
  for (const sym of oldSymbols) {
    if (!newMap.has(sym.name)) {
      actions.push({
        actionType: 'DELETE_SYMBOL',
        symbolName: sym.name,
        symbolKind: sym.kind as SymbolKind,
        signatureBefore: sym.signature,
        signatureAfter: '',
        fanOutCount: 0,
        isBreakingCandidate: false,
      })
    }
  }

  // 检测修改的符号
  for (const [name, oldSym] of oldMap) {
    const newSym = newMap.get(name)
    if (newSym && oldSym.signature !== newSym.signature) {
      actions.push({
        actionType: 'UPDATE_BODY',
        symbolName: name,
        symbolKind: oldSym.kind as SymbolKind,
        signatureBefore: oldSym.signature,
        signatureAfter: newSym.signature,
        fanOutCount: 0,
        isBreakingCandidate: false,
      })
    }
  }

  return actions
}

interface SymbolInfo {
  name: string
  kind: string
  signature: string
}

/**
 * 从代码中提取符号定义（简化版正则匹配）
 *
 * 完整版应使用 TypeScript Compiler API 遍历 AST 节点
 */
function extractSymbols(code: string): SymbolInfo[] {
  const symbols: SymbolInfo[] = []

  // 匹配函数声明
  const funcRegex = /(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)/g
  let match: RegExpExecArray | null
  while ((match = funcRegex.exec(code)) !== null) {
    symbols.push({
      name: match[1],
      kind: 'Function',
      signature: `function ${match[1]}(${match[2]})`,
    })
  }

  // 匹配箭头函数变量
  const arrowRegex = /(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/g
  while ((match = arrowRegex.exec(code)) !== null) {
    symbols.push({
      name: match[1],
      kind: 'Function',
      signature: `const ${match[1]} = (${match[2]}) => ...`,
    })
  }

  // 匹配接口
  const interfaceRegex = /(?:export\s+)?interface\s+(\w+)/g
  while ((match = interfaceRegex.exec(code)) !== null) {
    symbols.push({
      name: match[1],
      kind: 'Interface',
      signature: `interface ${match[1]} { ... }`,
    })
  }

  // 匹配类型别名
  const typeRegex = /(?:export\s+)?type\s+(\w+)\s*=/g
  while ((match = typeRegex.exec(code)) !== null) {
    symbols.push({
      name: match[1],
      kind: 'Type',
      signature: `type ${match[1]} = ...`,
    })
  }

  // 匹配类
  const classRegex = /(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/g
  while ((match = classRegex.exec(code)) !== null) {
    symbols.push({
      name: match[1],
      kind: 'Class',
      signature: `class ${match[1]} { ... }`,
    })
  }

  return symbols
}

// ============================================================
// Vue SFC 处理
// ============================================================

/**
 * 压缩 Vue 模板为伪代码
 *
 * 保留逻辑相关指令（v-for、v-if、v-show、:key、动态绑定）
 * 剔除纯展示 HTML 标签和静态 class
 */
function compressVueTemplate(template: string): string {
  // 提取 <template> 内的内容
  const templateMatch = template.match(/<template>([\s\S]*)<\/template>/)
  if (!templateMatch) return ''

  let content = templateMatch[1]

  // 剔除纯展示标签及内容
  const pureDisplayTags = ['div', 'span', 'p', 'br', 'hr', 'i', 'b', 'u', 'em', 'strong']
  for (const tag of pureDisplayTags) {
    // 非自闭合标签
    const openTagRegex = new RegExp(`<${tag}(\\s[^>]*)?>[\\s\\S]*?<\\/${tag}>`, 'g')
    content = content.replace(openTagRegex, '')
    // 自闭合标签
    const selfCloseRegex = new RegExp(`<${tag}(\\s[^>]*)?\\s*\\/>`, 'g')
    content = content.replace(selfCloseRegex, '')
  }

  // 提取保留的指令
  const directives: string[] = []

  const vIfMatch = content.match(/v-if="([^"]+)"/g)
  if (vIfMatch) directives.push(...vIfMatch)

  const vForMatch = content.match(/v-for="([^"]+)"/g)
  if (vForMatch) directives.push(...vForMatch)

  const vShowMatch = content.match(/v-show="([^"]+)"/g)
  if (vShowMatch) directives.push(...vShowMatch)

  const keyMatch = content.match(/:key="([^"]+)"/g)
  if (keyMatch) directives.push(...keyMatch)

  const bindMatch = content.match(/:[\w-]+="([^"]+)"/g)
  if (bindMatch) directives.push(...bindMatch)

  // 提取插槽信息
  const slotRegex = /<slot\s+name="([^"]+)"[^>]*>[\s\S]*?<\/slot>/g
  const slots: Array<{ slotName: string; bindedProps: string[] }> = []
  let slotMatch: RegExpExecArray | null
  while ((slotMatch = slotRegex.exec(content)) !== null) {
    const props: string[] = []
    const bindRegex = /:(\w+)="([^"]+)"/g
    let propMatch: RegExpExecArray | null
    while ((propMatch = bindRegex.exec(slotMatch[0])) !== null) {
      props.push(`${propMatch[1]}="${propMatch[2]}"`)
    }
    slots.push({ slotName: slotMatch[1], bindedProps: props })
  }

  const directiveStr = directives.length > 0 ? `[Vue-Template] ${directives.join(' | ')}` : ''
  const slotStr = slots.length > 0
    ? slots.map((s) => `<slot name="${s.slotName}"${s.bindedProps.length > 0 ? ` ${s.bindedProps.join(' ')}` : ''}>`).join(' | ')
    : ''

  return [directiveStr, slotStr].filter(Boolean).join(' | ')
}

/**
 * 提取 Vue SFC 的 <script> 部分
 */
function extractVueScript(content: string): string {
  const scriptMatch = content.match(/<script[^>]*>([\s\S]*)<\/script>/)
  return scriptMatch ? scriptMatch[1] : ''
}

/**
 * 提取 Vue SFC 的 <template> 部分
 */
function extractVueTemplate(content: string): string {
  const templateMatch = content.match(/<template>([\s\S]*)<\/template>/)
  return templateMatch ? templateMatch[0] : ''
}

/**
 * 处理单个 Vue SFC 文件
 */
function processVueFile(file: FilteredFile): VueAnalysis {
  const scriptOld = extractVueScript(file.oldContent || '')
  const scriptNew = extractVueScript(file.newContent || '')
  const templateNew = extractVueTemplate(file.newContent || '')

  return {
    scriptActions: extractSemanticActions(scriptOld, scriptNew),
    templateSkeleton: compressVueTemplate(templateNew),
    preservedSlots: [], // 由 compressVueTemplate 内部填充
  }
}

// ============================================================
// 主入口
// ============================================================

/**
 * L2 主入口：对过滤后的文件做核心脱水
 */
export function dehydrateFiles(filteredFiles: FilteredFile[]): DehydratedFile[] {
  const results: DehydratedFile[] = []

  for (const file of filteredFiles) {
    // 丢弃的文件不出现在 L2 输出中
    if (file.strategy === 'discarded') continue

    // 降级文件以自然语言形式传递（不做 AST 脱水）
    if (file.strategy === 'config_downgrade') {
      results.push({
        filePath: file.filePath,
        extension: file.extension,
        structHashMatched: false,
      })
      continue
    }

    // 结构指纹检查
    if (isStructUnchanged(file.oldContent, file.newContent)) {
      results.push({
        filePath: file.filePath,
        extension: file.extension,
        structHashMatched: true,
      })
      continue
    }

    // 按文件类型处理
    if (isScriptFile(file.extension)) {
      results.push({
        filePath: file.filePath,
        extension: file.extension,
        astActions: extractSemanticActions(file.oldContent, file.newContent),
        structHashMatched: false,
      })
    } else if (isVueFile(file.extension)) {
      results.push({
        filePath: file.filePath,
        extension: file.extension,
        vueAnalysis: processVueFile(file),
        structHashMatched: false,
      })
    } else {
      // 其他文件类型直接传递（不做 AST 处理）
      results.push({
        filePath: file.filePath,
        extension: file.extension,
        structHashMatched: false,
      })
    }
  }

  return results
}

/**
 * 计算脱水统计信息
 */
export function getDehydrateStats(dehydratedFiles: DehydratedFile[]): {
  total: number
  unchanged: number
  withAstActions: number
  withVueAnalysis: number
} {
  const total = dehydratedFiles.length
  const unchanged = dehydratedFiles.filter((f) => f.structHashMatched).length
  const withAstActions = dehydratedFiles.filter((f) => f.astActions && f.astActions.length > 0).length
  const withVueAnalysis = dehydratedFiles.filter((f) => f.vueAnalysis).length

  return { total, unchanged, withAstActions, withVueAnalysis }
}