import { execSync, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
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

const HIGH_RISK_PATTERNS = [
  /^packages\/(util|utils|shared|common|core|base|lib|request|http|api|types)/,
  /^packages\/.*\/(index|types)\.[jt]sx?$/,
  /^packages\/.*\/src\/(index|types)\.[jt]sx?$/,
  /^packages\/.*\/src\/[a-z]+\.ts$/,
]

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

// 项目根目录（从环境变量读取，或自动探测）
const REPO_ROOT = process.env.REPO_ROOT || (() => {
  try {
    return execSync('git rev-parse --show-toplevel', { encoding: 'utf-8' }).trim()
  } catch {
    return process.cwd()
  }
})()

// 常见的包管理器路径
const PACKAGE_MANAGERS = ['pnpm', 'npm', 'yarn']

// ============================================================
// 风险定级
// ============================================================

export function gradeRisk(filePath: string): RiskLevel {
  for (const pattern of HIGH_RISK_PATTERNS) {
    if (pattern.test(filePath)) return 'High'
  }
  for (const pattern of LOW_RISK_PATTERNS) {
    if (pattern.test(filePath)) return 'Low'
  }
  return 'High'
}

export function determineOverallRisk(files: FileDiff[]): RiskLevel {
  for (const file of files) {
    if (gradeRisk(file.filePath) === 'High') return 'High'
  }
  return 'Low'
}

// ============================================================
// 宏观拓扑锁定 — 真实 pnpm ls 命令
// ============================================================

/**
 * 检测当前项目使用的包管理器
 */
function detectPackageManager(): string {
  for (const pm of PACKAGE_MANAGERS) {
    try {
      execSync(`${pm} --version`, { encoding: 'utf-8', stdio: 'pipe' })
      return pm
    } catch {
      continue
    }
  }
  return 'pnpm'
}

/**
 * 白名单校验：只允许安全的包名/文件名字符
 */
function sanitizeShellArg(input: string): string {
  // 只允许字母、数字、下划线、点、斜杠、短横线
  return input.replace(/[^a-zA-Z0-9_./\-\\:@]/g, '')
}

/**
 * 通过 pnpm ls 获取依赖该包的上游工作空间列表
 *
 * 执行: pnpm ls --depth 0 --filter ...{changed-package} --json
 * 使用 execFileSync 避免 shell 注入
 */
export async function getUpstreamPackages(changedPackage: string): Promise<string[]> {
  const pm = detectPackageManager()
  const safePkg = sanitizeShellArg(changedPackage)
  console.log(`[Context] 包管理器: ${pm}, 变更包: ${safePkg}`)

  // 尝试通过包管理器获取上游依赖
  if (pm === 'pnpm') {
    try {
      // pnpm 在 Windows 上是 .cmd 文件，需用 execSync 带 shell 执行
      // 但参数已做 sanitizeShellArg 白名单过滤，安全可控
      const output = execSync(
        `pnpm ls --depth Infinity --filter "...${safePkg}" --json 2>/dev/null`,
        { encoding: 'utf-8', timeout: 10000, stdio: 'pipe', shell: 'bash' },
      ).trim()

      if (output) {
        const parsed = JSON.parse(output)
        const upstreams: string[] = []

        // pnpm ls 返回所有依赖该包的工作空间
        if (Array.isArray(parsed)) {
          for (const pkg of parsed) {
            if (pkg.name && pkg.path) {
              const relPath = path.relative(REPO_ROOT, pkg.path).replace(/\\/g, '/')
              if (relPath && !relPath.includes(changedPackage)) {
                upstreams.push(relPath)
              }
            }
          }
        }

        if (upstreams.length > 0) {
          console.log(`[Context] pnpm ls 发现 ${upstreams.length} 个上游: ${upstreams.join(', ')}`)
          return upstreams
        }
      }
    } catch (err) {
      console.warn(`[Context] pnpm ls 失败:`, (err as Error).message)
    }
  }

  // 方法2: 扫描 pnpm-workspace.yaml 或 package.json 的 workspaces 字段
  try {
    const workspacePkgs = detectWorkspacePackages()
    if (workspacePkgs.length > 0) {
      // 检查每个 workspace 的 package.json 是否依赖了变更包
      const changedPkgName = extractPackageName(changedPackage)
      const upstreams: string[] = []

      for (const ws of workspacePkgs) {
        if (ws === changedPackage) continue
        try {
          const pkgJsonPath = path.join(REPO_ROOT, ws, 'package.json')
          if (fs.existsSync(pkgJsonPath)) {
            const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'))
            const deps = { ...pkg.dependencies, ...pkg.devDependencies }
            if (changedPkgName && deps[changedPkgName]) {
              upstreams.push(ws)
            }
          }
        } catch { /* 跳过无法读取的包 */ }
      }

      if (upstreams.length > 0) {
        console.log(`[Context] 扫描 workspace 发现 ${upstreams.length} 个上游: ${upstreams.join(', ')}`)
        return upstreams
      }
    }
  } catch {
    // 静默失败
  }

  console.log(`[Context] 未找到上游依赖，返回空列表`)
  return []
}

/**
 * 检测 monorepo 的工作空间列表
 */
function detectWorkspacePackages(): string[] {
  // 尝试 pnpm-workspace.yaml
  const pnpmWorkspace = path.join(REPO_ROOT, 'pnpm-workspace.yaml')
  if (fs.existsSync(pnpmWorkspace)) {
    try {
      const content = fs.readFileSync(pnpmWorkspace, 'utf-8')
      const globs = content.match(/packages:\s*\n(\s+-[^\n]+\n?)+/)?.[0] || ''
      // 简化：提取 glob 目录
      const dirs = globs.match(/- ['"]?([^'"]+)['"]?/g) || []
      return dirs.map((d) => d.replace(/^-\s*['"]?|['"]?$/g, ''))
    } catch { /* 忽略 */ }
  }

  // 尝试根 package.json 的 workspaces
  const rootPkg = path.join(REPO_ROOT, 'package.json')
  if (fs.existsSync(rootPkg)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(rootPkg, 'utf-8'))
      if (pkg.workspaces) return pkg.workspaces
    } catch { /* 忽略 */ }
  }

  return []
}

/**
 * 从路径推断包名
 */
function extractPackageName(pkgPath: string): string | null {
  const pkgJsonPath = path.join(REPO_ROOT, pkgPath, 'package.json')
  if (fs.existsSync(pkgJsonPath)) {
    try {
      return JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')).name || null
    } catch { return null }
  }
  return null
}

// ============================================================
// 微观调用点射 — 真实 ripgrep 命令
// ============================================================

/**
 * 通过 ripgrep 在上游应用中定位具体调用点
 *
 * 执行: rg -n "symbolName" --type-add 'web:*.{ts,tsx,vue}' --type web -g '!node_modules' {upstreamDir}
 * 然后对命中文件做 AST 解析，提取最小闭环逻辑块
 */
export function findCallSites(
  symbolName: string,
  upstreamPackages: string[],
): ContextSnippet[] {
  const snippets: ContextSnippet[] = []

  for (const pkg of upstreamPackages) {
    const targetDir = path.join(REPO_ROOT, pkg)
    if (!fs.existsSync(targetDir)) {
      console.warn(`[Context] 目录不存在，跳过: ${targetDir}`)
      continue
    }

    // 尝试使用 ripgrep
    const results = searchWithRipgrep(symbolName, targetDir)

    if (results.length === 0) {
      // 回退: 使用 Node.js 原生搜索
      const fallback = searchWithNode(symbolName, targetDir)
      results.push(...fallback)
    }

    for (const result of results) {
      // AST 过滤：丢弃注释中的误报
      if (!filterFalsePositivesWithAST(result.filePath, symbolName)) {
        console.log(`[Context] AST 过滤丢弃: ${result.filePath} 中的 ${symbolName}（仅在注释中出现）`)
        continue
      }

      // 提取最小闭环代码块
      const snippet = extractMinimalBlock(result.content, symbolName)

      snippets.push({
        filePath: result.filePath,
        symbolName,
        snippet,
        packageName: pkg,
      })
    }
  }

  return snippets
}

/**
 * 使用 ripgrep 搜索
 */
function searchWithRipgrep(
  symbolName: string,
  targetDir: string,
): Array<{ filePath: string; content: string }> {
  const results: Array<{ filePath: string; content: string }> = []

  try {
    // 白名单校验：只允许安全的标识符
    const safeSymbol = symbolName.replace(/[^a-zA-Z0-9_$]/g, '')
    if (safeSymbol !== symbolName) {
      console.warn(`[Context] symbolName 包含不安全的字符，已过滤: ${symbolName} → ${safeSymbol}`)
    }
    const safeDir = sanitizeShellArg(targetDir)

    // 使用 execFileSync 以数组传参，彻底避免 shell 解析
    const output = execFileSync(
      'rg',
      ['-n', safeSymbol, '--type-add', 'web:*.{ts,tsx,vue,js,jsx,mjs}', '--type', 'web',
       '-g', '!node_modules', '-g', '!dist', '-g', '!coverage', '--max-count', '3', safeDir],
      { encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'] },
    ).trim()

    if (output) {
      const lines = output.split('\n')
      const fileResults = new Map<string, string[]>()

      for (const line of lines) {
        // rg 输出格式: path/to/file.ts:12:  code content
        const match = line.match(/^(.+?):(\d+):(.+)$/)
        if (match) {
          const [, filePath, lineNo, content] = match
          const relPath = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/')
          if (!fileResults.has(relPath)) {
            fileResults.set(relPath, [])
          }
          const entry = fileResults.get(relPath)!
          if (entry.length < 3) {
            entry.push(`第${lineNo}行: ${content.trim()}`)
          }
        }
      }

      for (const [filePath, entries] of fileResults) {
        results.push({
          filePath,
          content: entries.join('\n'),
        })
      }
    }
  } catch (err) {
    // rg 可能未安装或搜索无结果
    const exitCode = typeof err === 'object' && err !== null && 'status' in err ? (err as { status: number }).status : -1
    if (exitCode === 1) {
      // rg 返回 1 表示无匹配结果
      return results
    }
    // 其他错误（如 rg 未安装）
    console.warn(`[Context] ripgrep 不可用 (${err instanceof Error ? err.message : '未知错误'})，回退到 Node.js 搜索`)
  }

  return results
}

/**
 * 使用 Node.js 原生搜索（ripgrep 不可用时的回退）
 */
function searchWithNode(
  symbolName: string,
  targetDir: string,
): Array<{ filePath: string; content: string }> {
  const results: Array<{ filePath: string; content: string }> = []
  const extFilter = ['.ts', '.tsx', '.vue', '.js', '.jsx', '.mjs']

  try {
    function walkDir(dir: string) {
      if (!fs.existsSync(dir)) return
      const entries = fs.readdirSync(dir, { withFileTypes: true })

      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage') continue

        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walkDir(fullPath)
        } else if (entry.isFile() && extFilter.includes(path.extname(entry.name))) {
          try {
            const content = fs.readFileSync(fullPath, 'utf-8')
            const lines = content.split('\n')
            const matches: string[] = []

            for (let i = 0; i < lines.length && matches.length < 3; i++) {
              if (lines[i].includes(symbolName)) {
                matches.push(`第${i + 1}行: ${lines[i].trim()}`)
              }
            }

            if (matches.length > 0) {
              const relPath = path.relative(REPO_ROOT, fullPath).replace(/\\/g, '/')
              results.push({
                filePath: relPath,
                content: matches.join('\n'),
              })
            }
          } catch { /* 跳过无法读取的文件 */ }
        }
      }
    }

    walkDir(targetDir)
  } catch {
    // 静默失败
  }

  return results
}

/**
 * 对命中的文件做 AST 解析，过滤注释中的误报（rg 无法区分注释和代码）
 */
function filterFalsePositivesWithAST(
  filePath: string,
  symbolName: string,
): boolean {
  try {
    const fullPath = path.join(REPO_ROOT, filePath)
    if (!fs.existsSync(fullPath)) return false
    const content = fs.readFileSync(fullPath, 'utf-8')

    // 用 TS Compiler API 解析
    const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true)

    // 遍历 AST，检查 symbolName 是否出现在代码逻辑中（非注释）
    let found = false

    function walk(node: ts.Node) {
      if (found) return

      // 跳过注释节点
      if (node.kind === ts.SyntaxKind.SingleLineCommentTrivia ||
          node.kind === ts.SyntaxKind.MultiLineCommentTrivia) {
        return
      }

      // 检查 Identifier 节点
      if (ts.isIdentifier(node) && node.text === symbolName) {
        // 排除声明本身（如 import { debounce } from '...' 中的 debounce 不算引用）
        const parent = node.parent
        if (parent &&
            !ts.isImportSpecifier(parent) &&
            !ts.isExportSpecifier(parent) &&
            !ts.isFunctionDeclaration(parent) &&
            !ts.isVariableDeclaration(parent) &&
            !ts.isParameter(parent) &&
            !ts.isPropertyAssignment(parent)) {
          found = true
          return
        }
      }

      ts.forEachChild(node, walk)
    }

    walk(sourceFile)
    return found
  } catch {
    // 解析失败时保留结果（宁放过不误杀）
    return true
  }
}

/**
 * 提取包含调用的最小闭环逻辑块
 * 不整文件抓取，只提取包含调用的函数体、watch 回调等
 */
function extractMinimalBlock(content: string, symbolName: string): string {
  // 提取关键行及其上下文（前后各 2 行）
  const lines = content.split('\n')
  const result: string[] = []

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(symbolName)) {
      const start = Math.max(0, i - 2)
      const end = Math.min(lines.length, i + 3)
      result.push(`... (${start + 1}-${end}行)`)
      for (let j = start; j < end; j++) {
        const prefix = j === i ? '→' : ' '
        result.push(`${prefix} ${lines[j]}`)
      }
      result.push('...')
    }
  }

  return result.join('\n')
}

// ============================================================
// 上下文深度截断
// ============================================================

export function truncateContext(snippets: ContextSnippet[], maxChars: number = 2000): string {
  let result = ''
  let totalChars = 0

  for (const snippet of snippets) {
    const entry = `\n📦 ${snippet.packageName} → ${snippet.filePath}:\n调用符号: ${snippet.symbolName}\n代码片段:\n${snippet.snippet}\n`

    if (totalChars + entry.length > maxChars) {
      const remaining = maxChars - totalChars
      if (remaining > 50) {
        result += entry.slice(0, remaining) + '\n... (截断)'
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

  if (overallRisk === 'High') {
    console.log(`[Context] 高风险变更，触发上下文检索...`)
    console.log(`[Context] 项目根目录: ${REPO_ROOT}`)

    const highRiskFiles = files.filter((f) => gradeRisk(f.filePath) === 'High')

    for (const file of highRiskFiles) {
      const parts = file.filePath.split('/')
      const changedPackage = parts.slice(0, 2).join('/')

      // 宏观拓扑锁定 — 真实 pnpm ls
      const upstreamPkgs = await getUpstreamPackages(changedPackage)

      if (upstreamPkgs.length === 0) {
        console.log(`[Context] ${changedPackage} 无上游依赖，跳过微观检索`)
        continue
      }

      // 微观调用点射 — 真实 ripgrep
      const fileName = file.filePath.split('/').pop()?.replace(/\.[jt]sx?$/, '') || ''
      const snippets = findCallSites(fileName, upstreamPkgs)
      console.log(`[Context] 找到 ${snippets.length} 处调用点`)
      allSnippets.push(...snippets)
    }
  } else {
    console.log(`[Context] 低风险变更，跳过上下文检索`)
  }

  // 上下文截断
  const truncatedContext = truncateContext(allSnippets)

  return {
    overallRisk,
    contextSnippets: allSnippets,
    truncatedContext,
  }
}