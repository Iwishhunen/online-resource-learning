import ts from 'typescript'
import crypto from 'node:crypto'
import { LRUCache } from 'lru-cache'
import { parse as parseVue } from '@vue/compiler-sfc'
import type { FilteredFile, DehydratedFile, AstAction, VueAnalysis, SymbolKind, AstActionType } from '@review/shared'

/**
 * LRU 缓存：AST 解析结果
 * Key = [文件路径 + Git Blob Hash]，避免重复解析引发 CPU 飙升
 */
const astCache = new LRUCache<string, { structHash: string; actions: AstAction[] }>({
  max: 500,
  ttl: 1000 * 60 * 30, // 30 分钟过期
})

/**
 * 生成缓存 Key
 */
function cacheKey(filePath: string, blobHash?: string): string {
  return `${filePath}:${blobHash || 'unknown'}`
}

/**
 * L2 核心脱水与语义重塑
 *
 * 基于原生 TypeScript Compiler API 实现：
 * - 精确 AST 结构指纹 Hash（SHA-1）
 * - 语义操作流（JSONL 格式）
 * - Vue SFC 伪代码压缩
 */

// ============================================================
// 文件类型判断
// ============================================================

function isScriptFile(ext: string): boolean {
  return ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)
}

function isVueFile(ext: string): boolean {
  return ext === '.vue'
}

// ============================================================
// 基于 AST 的结构指纹 Hash
// ============================================================

/**
 * 生成 AST 结构指纹
 *
 * 核心思想：遍历 AST，只保留核心逻辑节点的结构信息（kind + name + 子节点 kind 序列），
 * 剥离 WhitespaceTrivia、Comment 等格式化噪音，生成 SHA-1 哈希。
 *
 * 新旧 Hash 一致 → 0 Token 丢弃
 */
export function computeStructHash(code: string, filePath?: string, blobHash?: string): string {
  // 缓存命中
  if (filePath && blobHash) {
    const key = cacheKey(filePath, blobHash)
    const cached = astCache.get(key)
    if (cached) return cached.structHash
  }

  const sourceFile = ts.createSourceFile('temp.ts', code, ts.ScriptTarget.Latest, true)
  const fingerprint = extractStructFingerprint(sourceFile)
  const hash = crypto.createHash('sha1').update(fingerprint).digest('hex')

  // 写入缓存
  if (filePath && blobHash) {
    const key = cacheKey(filePath, blobHash)
    astCache.set(key, { structHash: hash, actions: [] })
  }

  return hash
}

/**
 * 提取 AST 结构指纹字符串
 *
 * 只保留以下节点的 kind + 标识符名称：
 * - FunctionDeclaration, FunctionExpression, ArrowFunction
 * - VariableDeclaration, VariableStatement
 * - ClassDeclaration, InterfaceDeclaration, TypeAliasDeclaration
 * - MethodDeclaration, MethodSignature
 * - Parameter, PropertyDeclaration, PropertySignature
 * - ExportKeyword, ImportDeclaration, ExportDeclaration
 */
function extractStructFingerprint(node: ts.Node): string {
  const parts: string[] = []

  function walk(n: ts.Node) {
    const kind = ts.SyntaxKind[n.kind]

    // 跳过注释和空白
    if (n.kind === ts.SyntaxKind.SingleLineCommentTrivia ||
        n.kind === ts.SyntaxKind.MultiLineCommentTrivia ||
        n.kind === ts.SyntaxKind.WhitespaceTrivia) {
      return
    }

    // 只记录核心逻辑节点
    const coreKinds = new Set([
      ts.SyntaxKind.FunctionDeclaration,
      ts.SyntaxKind.FunctionExpression,
      ts.SyntaxKind.ArrowFunction,
      ts.SyntaxKind.VariableDeclaration,
      ts.SyntaxKind.ClassDeclaration,
      ts.SyntaxKind.InterfaceDeclaration,
      ts.SyntaxKind.TypeAliasDeclaration,
      ts.SyntaxKind.MethodDeclaration,
      ts.SyntaxKind.MethodSignature,
      ts.SyntaxKind.Parameter,
      ts.SyntaxKind.PropertyDeclaration,
      ts.SyntaxKind.PropertySignature,
      ts.SyntaxKind.Constructor,
      ts.SyntaxKind.GetAccessor,
      ts.SyntaxKind.SetAccessor,
      ts.SyntaxKind.ModuleDeclaration,
      ts.SyntaxKind.EnumDeclaration,
    ])

    if (coreKinds.has(n.kind)) {
      const name = getName(n)
      // 格式：FunctionDeclaration:myFunc|Parameter:items|Parameter:keyword
      parts.push(`${kind}:${name}`)
    }

    // 记录类型引用（Interface, Type 的被引用关系）
    if (n.kind === ts.SyntaxKind.TypeReference) {
      const typeName = (n as ts.TypeReferenceNode).typeName.getText()
      parts.push(`TypeRef:${typeName}`)
    }

    ts.forEachChild(n, walk)
  }

  walk(node)
  return parts.join('|')
}

/**
 * 获取 AST 节点的标识符名称
 */
function getName(node: ts.Node): string {
  interface NamedNode extends ts.Node { name?: ts.Node }
  const namedNode = node as NamedNode
  if (namedNode.name && ts.isIdentifier(namedNode.name)) {
    return namedNode.name.text
  }
  // 变量声明可能在 VariableDeclarationList 中
  if (ts.isVariableDeclaration(node)) {
    if (ts.isIdentifier(node.name)) {
      return node.name.text
    }
    if (ts.isObjectBindingPattern(node.name) || ts.isArrayBindingPattern(node.name)) {
      return '(destructuring)'
    }
  }
  // 导出的函数名
  if (ts.isFunctionDeclaration(node) && node.name) {
    return node.name.text
  }
  return ''
}

/**
 * 判断结构指纹是否一致
 */
export function isStructUnchanged(
  oldCode: string | null,
  newCode: string | null,
  filePath?: string,
  oldBlobHash?: string,
  newBlobHash?: string,
): boolean {
  if (!oldCode || !newCode) return false
  return computeStructHash(oldCode, filePath, oldBlobHash) === computeStructHash(newCode, filePath, newBlobHash)
}

// ============================================================
// 基于 AST Diff 的语义操作提取
// ============================================================

/**
 * 提取新旧代码之间的 AST 语义操作
 */
function extractSemanticActions(
  oldContent: string | null,
  newContent: string | null,
  oldFile?: string,
  newFile?: string,
  oldBlobHash?: string,
  newBlobHash?: string,
): AstAction[] {
  // 缓存命中（基于新旧文件路径+Blob Hash）
  if (oldFile && newFile && oldBlobHash && newBlobHash) {
    const key = `actions:${cacheKey(oldFile, oldBlobHash)}:${cacheKey(newFile, newBlobHash)}`
    const cached = astCache.get(key)
    if (cached?.actions.length) return cached.actions
  }

  const actions = computeActions(oldContent, newContent)

  // 写入缓存
  if (oldFile && newFile && oldBlobHash && newBlobHash) {
    const key = `actions:${cacheKey(oldFile, oldBlobHash)}:${cacheKey(newFile, newBlobHash)}`
    astCache.set(key, { structHash: '', actions })
  }

  return actions
}

/**
 * 实际计算 AST 语义操作（被 extractSemanticActions 调用，带缓存包装）
 */
function computeActions(
  oldContent: string | null,
  newContent: string | null,
): AstAction[] {
  const actions: AstAction[] = []

  if (!oldContent && newContent) {
    // 新增文件 — 不做 Diff，全部标记为 ADD
    return actions
  }
  if (oldContent && !newContent) {
    // 删除文件 — 不做 Diff
    return actions
  }
  if (!oldContent || !newContent) return actions

  // 解析新旧 AST
  const oldSource = ts.createSourceFile('old.ts', oldContent, ts.ScriptTarget.Latest, true)
  const newSource = ts.createSourceFile('new.ts', newContent, ts.ScriptTarget.Latest, true)

  // 提取新旧顶层声明
  const oldDeclarations = collectTopLevelDeclarations(oldSource)
  const newDeclarations = collectTopLevelDeclarations(newSource)

  const oldMap = new Map(oldDeclarations.map((d) => [d.name, d]))
  const newMap = new Map(newDeclarations.map((d) => [d.name, d]))

  // 检测新增的声明
  for (const decl of newDeclarations) {
    if (!oldMap.has(decl.name)) {
      actions.push({
        actionType: 'ADD_SYMBOL',
        symbolName: decl.name,
        symbolKind: decl.kind,
        signatureBefore: '',
        signatureAfter: truncateSignature(decl.text),
        fanOutCount: 0,
        isBreakingCandidate: false,
      })
    }
  }

  // 检测删除的声明
  for (const decl of oldDeclarations) {
    if (!newMap.has(decl.name)) {
      actions.push({
        actionType: 'DELETE_SYMBOL',
        symbolName: decl.name,
        symbolKind: decl.kind,
        signatureBefore: truncateSignature(decl.text),
        signatureAfter: '',
        fanOutCount: 0,
        isBreakingCandidate: false,
      })
    }
  }

  // 检测修改的声明
  for (const [name, oldDecl] of oldMap) {
    const newDecl = newMap.get(name)
    if (!newDecl) continue

    // 对比签名（参数列表 + 返回类型）
    const oldSig = extractSignature(oldDecl.node)
    const newSig = extractSignature(newDecl.node)

    if (oldSig.full !== newSig.full) {
      // 判断是参数变更还是返回类型变更
      if (oldSig.params !== newSig.params) {
        // 检测参数变更类型
        const oldParamNames = oldSig.params.split(',')
        const newParamNames = newSig.params.split(',')

        if (newParamNames.length > oldParamNames.length) {
          actions.push({
            actionType: 'ADD_PARAMETER',
            symbolName: name,
            symbolKind: oldDecl.kind,
            signatureBefore: oldSig.full,
            signatureAfter: newSig.full,
            fanOutCount: 0,
            isBreakingCandidate: newParamNames.length > oldParamNames.length + 1,
          })
        } else if (newParamNames.length < oldParamNames.length) {
          actions.push({
            actionType: 'DELETE_PARAMETER',
            symbolName: name,
            symbolKind: oldDecl.kind,
            signatureBefore: oldSig.full,
            signatureAfter: newSig.full,
            fanOutCount: 0,
            isBreakingCandidate: true,
          })
        } else {
          actions.push({
            actionType: 'UPDATE_BODY',
            symbolName: name,
            symbolKind: oldDecl.kind,
            signatureBefore: oldSig.full,
            signatureAfter: newSig.full,
            fanOutCount: 0,
            isBreakingCandidate: false,
          })
        }
      } else if (oldSig.returnType !== newSig.returnType) {
        actions.push({
          actionType: 'UPDATE_RETURN_TYPE',
          symbolName: name,
          symbolKind: oldDecl.kind,
          signatureBefore: oldSig.full,
          signatureAfter: newSig.full,
          fanOutCount: 0,
          isBreakingCandidate: true,
        })
      } else {
        actions.push({
          actionType: 'UPDATE_BODY',
          symbolName: name,
          symbolKind: oldDecl.kind,
          signatureBefore: oldSig.full,
          signatureAfter: newSig.full,
          fanOutCount: 0,
          isBreakingCandidate: false,
        })
      }
    }
  }

  // 计算扇出值（引用次数）
  for (const action of actions) {
    action.fanOutCount = countReferences(newSource, action.symbolName)
    action.isBreakingCandidate = action.isBreakingCandidate || action.fanOutCount > 10
  }

  return actions
}

// ============================================================
// MOVE 视角转换 — 跨文件符号移动检测
// ============================================================

/**
 * 导出的符号信息（含 Import/Export 上下文）
 */
interface ExportedSymbol {
  symbolName: string
  symbolKind: SymbolKind
  signature: string
  filePath: string
  /** 该文件导出的所有符号名 */
  exports: string[]
  /** 该文件导入的依赖 */
  imports: Array<{ name: string; from: string }>
}

/**
 * 从文件中提取所有导出符号及其 Import/Export 上下文
 */
function extractExportedSymbols(
  code: string,
  filePath: string,
): ExportedSymbol[] {
  const source = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true)
  const symbols: ExportedSymbol[] = []

  // 收集所有 import 语句
  const imports: Array<{ name: string; from: string }> = []
  ts.forEachChild(source, (node) => {
    if (ts.isImportDeclaration(node)) {
      const moduleSpecifier = (node.moduleSpecifier as ts.StringLiteral).text
      if (node.importClause) {
        // 默认导入
        if (node.importClause.name) {
          imports.push({ name: node.importClause.name.text, from: moduleSpecifier })
        }
        // 命名导入
        if (node.importClause.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
          for (const el of node.importClause.namedBindings.elements) {
            imports.push({ name: el.name.text, from: moduleSpecifier })
          }
        }
      }
    }
  })

  // 收集所有 export 语句
  const exports: string[] = []
  ts.forEachChild(source, (node) => {
    if (ts.isExportDeclaration(node)) {
      // export { x } from '...'
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          exports.push(el.name.text)
        }
      }
    }
  })

  // 收集所有带 export 修饰的声明
  const decls = collectTopLevelDeclarations(source)
  for (const decl of decls) {
    // 检查是否有 export 修饰符
    const hasExport = (ts.canHaveModifiers(decl.node) ? ts.getModifiers(decl.node) : [])?.some(
      (m) => m.kind === ts.SyntaxKind.ExportKeyword,
    ) || false

    if (hasExport) {
      exports.push(decl.name)
    }

    symbols.push({
      symbolName: decl.name,
      symbolKind: decl.kind,
      signature: truncateSignature(decl.text),
      filePath,
      exports: hasExport ? [decl.name] : [],
      imports,
    })
  }

  return symbols
}

/**
 * 跨文件检测符号移动
 *
 * 逻辑：
 * 1. 收集所有文件的导出符号
 * 2. 如果符号在旧文件存在但在新文件中消失，且出现在另一个新文件中 → MOVE
 * 3. 附加移动前后的 Import/Export 路径片段
 */
function detectCrossFileMoves(
  filteredFiles: FilteredFile[],
  dehydratedResults: DehydratedFile[],
): void {
  // 收集所有文件的导出符号
  const oldSymbols = new Map<string, ExportedSymbol>()  // symbolName → symbol
  const newSymbols = new Map<string, ExportedSymbol>()

  for (const file of filteredFiles) {
    if (file.strategy !== 'full_review') continue

    if (file.oldContent) {
      const symbols = extractExportedSymbols(file.oldContent, file.filePath)
      for (const sym of symbols) {
        oldSymbols.set(`${file.filePath}:${sym.symbolName}`, sym)
      }
    }

    if (file.newContent) {
      const symbols = extractExportedSymbols(file.newContent, file.filePath)
      for (const sym of symbols) {
        newSymbols.set(`${file.filePath}:${sym.symbolName}`, sym)
      }
    }
  }

  // 检测 MOVE：旧文件有、新文件没有 → 检查是否出现在其他新文件中
  for (const [key, oldSym] of oldSymbols) {
    if (!newSymbols.has(key)) {
      // 该符号在原文件中消失了，检查是否出现在其他文件中
      for (const [newKey, newSym] of newSymbols) {
        if (newSym.symbolName === oldSym.symbolName && newSym.filePath !== oldSym.filePath) {
          // 找到 MOVE！
          const targetFile = dehydratedResults.find((f) => f.filePath === newSym.filePath)
          if (targetFile) {
            if (!targetFile.astActions) targetFile.astActions = []

            // 检查是否已有 MOVE_SYMBOL（避免重复）
            const alreadyMoved = targetFile.astActions.some(
              (a) => a.actionType === 'MOVE_SYMBOL' && a.symbolName === oldSym.symbolName,
            )
            if (alreadyMoved) continue

            // 提取 Import/Export 上下文
            const oldImports = oldSym.imports.map((i) => `import { ${i.name} } from '${i.from}'`)
            const newImports = newSym.imports.map((i) => `import { ${i.name} } from '${i.from}'`)
            const oldExports = oldSym.exports.length > 0 ? `export { ${oldSym.exports.join(', ')} }` : ''
            const newExports = newSym.exports.length > 0 ? `export { ${newSym.exports.join(', ')} }` : ''

            targetFile.astActions.push({
              actionType: 'MOVE_SYMBOL',
              symbolName: oldSym.symbolName,
              symbolKind: oldSym.symbolKind,
              signatureBefore: `${oldSym.filePath}: ${oldSym.signature}`,
              signatureAfter: `${newSym.filePath}: ${newSym.signature}`,
              moveContext: {
                fromPath: oldSym.filePath,
                toPath: newSym.filePath,
                isExportChanged: oldExports !== newExports,
              },
              fanOutCount: 0,
              isBreakingCandidate: true, // 跨文件移动默认标记为破坏性变更候选
            })

            console.log(`[L2 MOVE] ${oldSym.symbolName}: ${oldSym.filePath} → ${newSym.filePath}`)
            break
          }
        }
      }
    }
  }
}

/**
 * 顶层声明信息
 */
interface TopLevelDecl {
  name: string
  kind: SymbolKind
  text: string
  node: ts.Node
}

/**
 * 收集顶层声明
 */
function collectTopLevelDeclarations(source: ts.SourceFile): TopLevelDecl[] {
  const decls: TopLevelDecl[] = []

  ts.forEachChild(source, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      decls.push({ name: node.name.text, kind: 'Function', text: node.getText(), node })
    } else if (ts.isClassDeclaration(node) && node.name) {
      decls.push({ name: node.name.text, kind: 'Class', text: node.getText(), node })
    } else if (ts.isInterfaceDeclaration(node) && node.name) {
      decls.push({ name: node.name.text, kind: 'Interface', text: node.getText(), node })
    } else if (ts.isTypeAliasDeclaration(node) && node.name) {
      decls.push({ name: node.name.text, kind: 'Type', text: node.getText(), node })
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          decls.push({ name: decl.name.text, kind: 'Variable', text: decl.getText(), node: decl })
        }
      }
    } else if (ts.isModuleDeclaration(node) && node.name) {
      decls.push({ name: node.name.text, kind: 'Variable', text: node.getText(), node })
    } else if (ts.isEnumDeclaration(node) && node.name) {
      decls.push({ name: node.name.text, kind: 'Variable', text: node.getText(), node })
    }
  })

  return decls
}

/**
 * 提取函数/方法的签名（参数列表 + 返回类型 + 函数体前 500 字符）
 */
function extractSignature(node: ts.Node): { params: string; returnType: string; full: string } {
  let params = ''
  let returnType = ''
  let body = ''

  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
      ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    params = node.parameters.map((p) => {
      const name = p.name.getText()
      const type = p.type ? p.type.getText() : 'any'
      const optional = p.questionToken ? '?' : ''
      return `${name}${optional}:${type}`
    }).join(',')

    returnType = node.type ? node.type.getText() : 'void'

    // 保留函数体内容（截断前 500 字符），让 LLM 能审查实际代码
    if (node.body) {
      body = node.body.getText().slice(0, 500)
    }
  }

  const full = `(${params}) => ${returnType} ${body}`
  return { params, returnType, full }
}

/**
 * 截断签名文本（控制长度）
 */
function truncateSignature(sig: string, maxLen: number = 200): string {
  return sig.length > maxLen ? sig.slice(0, maxLen) + '...' : sig
}

/**
 * 统计符号在 AST 中的引用次数
 */
function countReferences(source: ts.SourceFile, symbolName: string): number {
  let count = 0

  function walk(node: ts.Node) {
    if (ts.isIdentifier(node) && node.text === symbolName) {
      // 排除声明本身
      const parent = node.parent
      if (parent && !ts.isVariableDeclaration(parent) &&
          !ts.isFunctionDeclaration(parent) &&
          !ts.isParameter(parent)) {
        count++
      }
    }
    ts.forEachChild(node, walk)
  }

  walk(source)
  return count
}

// ============================================================
// Vue SFC 处理
// ============================================================

/**
 * 压缩 Vue 模板为伪代码
 */
function compressVueTemplate(template: string): string {
  const templateMatch = template.match(/<template>([\s\S]*)<\/template>/)
  if (!templateMatch) return ''

  let content = templateMatch[1]

  // 剔除纯展示标签
  const pureDisplayTags = ['div', 'span', 'p', 'br', 'hr', 'i', 'b', 'u', 'em', 'strong']
  for (const tag of pureDisplayTags) {
    const openTagRegex = new RegExp(`<${tag}(\\s[^>]*)?>[\\s\\S]*?<\\/${tag}>`, 'g')
    content = content.replace(openTagRegex, '')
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

function extractVueScript(content: string): string {
  try {
    const { descriptor } = parseVue(content)
    return descriptor.script?.content || descriptor.scriptSetup?.content || ''
  } catch {
    console.warn('[Vue] @vue/compiler-sfc 解析失败，回退到正则')
    const scriptMatch = content.match(/<script[^>]*>([\s\S]*)<\/script>/)
    return scriptMatch ? scriptMatch[1] : ''
  }
}

function extractVueTemplate(content: string): string {
  try {
    const { descriptor } = parseVue(content)
    if (descriptor.template) {
      return `<template>${descriptor.template.content}</template>`
    }
    return ''
  } catch {
    console.warn('[Vue] @vue/compiler-sfc 解析失败，回退到正则')
    const templateMatch = content.match(/<template>([\s\S]*)<\/template>/)
    return templateMatch ? templateMatch[0] : ''
  }
}

function processVueFile(file: FilteredFile): VueAnalysis {
  const scriptOld = extractVueScript(file.oldContent || '')
  const scriptNew = extractVueScript(file.newContent || '')
  const templateNew = extractVueTemplate(file.newContent || '')

  return {
    scriptActions: extractSemanticActions(scriptOld, scriptNew, file.filePath, file.filePath, file.oldBlobHash, file.newBlobHash),
    templateSkeleton: compressVueTemplate(templateNew),
    preservedSlots: [],
  }
}

// ============================================================
// 主入口
// ============================================================

export function dehydrateFiles(filteredFiles: FilteredFile[]): DehydratedFile[] {
  const results: DehydratedFile[] = []

  for (const file of filteredFiles) {
    if (file.strategy === 'discarded') continue

    if (file.strategy === 'config_downgrade') {
      results.push({
        filePath: file.filePath,
        extension: file.extension,
        structHashMatched: false,
      })
      continue
    }

    // 结构指纹检查（基于 AST）
    if (isStructUnchanged(file.oldContent, file.newContent, file.filePath, file.oldBlobHash, file.newBlobHash)) {
      results.push({
        filePath: file.filePath,
        extension: file.extension,
        structHashMatched: true,
      })
      continue
    }

    if (isScriptFile(file.extension)) {
      results.push({
        filePath: file.filePath,
        extension: file.extension,
        astActions: extractSemanticActions(file.oldContent, file.newContent, file.filePath, file.filePath, file.oldBlobHash, file.newBlobHash),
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
      results.push({
        filePath: file.filePath,
        extension: file.extension,
        structHashMatched: false,
      })
    }
  }

  // 跨文件 MOVE 检测
  detectCrossFileMoves(filteredFiles, results)

  return results
}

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