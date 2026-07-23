// ============================================================
// AI Code Review - 共享类型定义
// 定义了整个 Pipeline 中各模块之间的数据接口
// ============================================================

// ============================================================
// 1. Git Diff 原始输入
// ============================================================

/** 单个文件的 Git Diff 信息 */
export interface FileDiff {
  /** 文件路径（相对仓库根目录） */
  filePath: string
  /** 文件扩展名 */
  extension: string
  /** 旧版本文件内容（可为空，如新增文件） */
  oldContent: string | null
  /** 新版本文件内容（可为空，如删除文件） */
  newContent: string | null
  /** Git Blob Hash（旧版本） */
  oldBlobHash?: string
  /** Git Blob Hash（新版本） */
  newBlobHash?: string
  /** 变更状态 */
  status: 'added' | 'modified' | 'deleted' | 'renamed'
}

/** GitLab MR / Commit 的原始数据 */
export interface ReviewInput {
  repoName: string
  sourceBranch: string
  targetBranch: string
  commitMessage: string
  /** MR 或 Commit 的标题 */
  title: string
  /** 变更的文件列表 */
  files: FileDiff[]
  /** GitLab MR IID（回写评论时需要） */
  mergeRequestIid?: number
  /** GitLab 项目 ID */
  projectId?: number
}

// ============================================================
// 2. L1 前置粗筛输出
// ============================================================

/** L1 过滤后的文件项 */
export interface FilteredFile {
  filePath: string
  extension: string
  /** 处理策略 */
  strategy: 'full_review' | 'config_downgrade' | 'discarded'
  /** 如果是降级处理，附带自然语言提示 */
  configHint?: string
  oldContent: string | null
  newContent: string | null
  oldBlobHash?: string
  newBlobHash?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
}

// ============================================================
// 3. L2 AST 脱水输出（语义操作流）
// ============================================================

/** AST 语义操作类型 */
export type AstActionType =
  | 'UPDATE_BODY'
  | 'ADD_PARAMETER'
  | 'DELETE_PARAMETER'
  | 'UPDATE_RETURN_TYPE'
  | 'MOVE_SYMBOL'
  | 'ADD_SYMBOL'
  | 'DELETE_SYMBOL'

/** 符号种类 */
export type SymbolKind = 'Function' | 'Class' | 'Interface' | 'Variable' | 'Type'

/** 单个 AST 语义操作 */
export interface AstAction {
  actionType: AstActionType
  symbolName: string
  symbolKind: SymbolKind
  signatureBefore: string
  signatureAfter: string
  /** 移动上下文（仅 MOVE_SYMBOL 时存在） */
  moveContext?: {
    fromPath: string
    toPath: string
    isExportChanged: boolean
  }
  /** 扇出值（被引用的次数） */
  fanOutCount: number
  /** 是否破坏性变更候选 */
  isBreakingCandidate: boolean
}

/** Vue SFC 分析结果 */
export interface VueAnalysis {
  scriptActions: AstAction[]
  /** 伪代码压缩后的模板骨架 */
  templateSkeleton: string
  /** 保留的插槽信息 */
  preservedSlots: Array<{
    slotName: string
    bindedProps: string[]
  }>
}

/** 单个文件的脱水结果 */
export interface DehydratedFile {
  filePath: string
  extension: '.ts' | '.js' | '.vue' | string
  /** TS/JS 文件的 AST 操作流 */
  astActions?: AstAction[]
  /** Vue 文件的分析结果 */
  vueAnalysis?: VueAnalysis
  /** 未变更的结构指纹（用于 0 Token 丢弃） */
  structHashMatched?: boolean
}

// ============================================================
// 4. L3 语义聚类输出
// ============================================================

/** 变更强度等级 */
export type ChangeIntensity = 'LARGE_SCALE_REFACTOR' | 'DAILY_PATCH'

/** 语义聚类后的批量上下文 */
export interface BatchContext {
  aggregatedPatterns: string[]
  developerProvidedIntent: string
  riskFocus: string
}

// ============================================================
// 5. L4 最终发送给 LLM 的 Payload
// ============================================================

/** 1阶和2阶的审查 Payload（< 50K Token） */
export interface ReviewPayload {
  metadata: {
    repoName: string
    sourceBranch: string
    targetBranch: string
    totalFilesChanged: number
    totalSemanticActions: number
    changeIntensity: ChangeIntensity
  }
  batchContext: BatchContext
  fileChanges: DehydratedFile[]
}

/** 3阶骨架 Payload（> 50K Token） */
export interface SkeletonPayload {
  metadata: {
    repoName: string
    triggerReason: 'EPIC_REFACTOR_EXCEED_50K'
    totalExportsScanned: number
  }
  exportedSymbols: Array<{
    symbolName: string
    symbolKind: 'Interface' | 'Type' | 'ExportedFunction' | 'Class'
    fullSignature: string
  }>
  dependencyGraph: {
    nodes: string[]
    edges: Array<{
      from: string
      to: string
      importedNames: string[]
    }>
    circularDependenciesDetected: Array<[string, string]>
  }
}

/** 分发等级 */
export type DispatchTier = 1 | 2 | 3

// ============================================================
// 6. LLM 审查结果输出
// ============================================================

/** 审查严重程度 */
export type Severity = 'High' | 'Medium'

/** 审查类别 */
export type ReviewCategory = '并发竞争' | '内存泄漏' | '边界缺失' | '向下兼容性' | '安全漏洞'

/** 单条审查评论 */
export interface ReviewComment {
  filePath: string
  line: number
  severity: Severity
  category: ReviewCategory
  comment: string
  suggestionCode: string
}

// ============================================================
// 7. 上下文增强相关
// ============================================================

/** 风险等级 */
export type RiskLevel = 'Low' | 'High'

/** 上下文增强结果 */
export interface ContextSnippet {
  /** 来源文件路径 */
  filePath: string
  /** 调用的函数/变量名 */
  symbolName: string
  /** 最小闭环代码片段 */
  snippet: string
  /** 所在包名 */
  packageName: string
}

// ============================================================
// 8. 团队规范
// ============================================================

/** 单一规范规则 */
export interface ReviewRule {
  /** 路径匹配模式（如 src/**\/*.vue） */
  pattern: string
  /** 规则描述 */
  description: string
}

/** 完整的 .ai-review-rules.yml 结构 */
export interface ReviewRulesConfig {
  version: string
  rules: ReviewRule[]
}

// ============================================================
// 结构化审查输出（GitLab AI Review 格式）
// ============================================================

export interface StructuredReviewOutput {
  /** 变更摘要（一段话） */
  summary: string
  /** 每个文件的变更摘要 */
  fileChanges: Array<{
    file: string
    summary: string
  }>
  /** 审查发现的问题 */
  issues: Array<{
    file: string
    line: number
    severity: '严重' | '一般'
    category: string
    description: string
    /** 修复建议（GitLab suggestion diff 格式） */
    suggestion?: string
  }>
}

// ============================================================
// 9. Pipeline 上下文（贯穿整个流程）
// ============================================================

/** 贯穿整个 Pipeline 的上下文 */
export interface PipelineContext {
  input: ReviewInput
  filteredFiles?: FilteredFile[]
  dehydratedFiles?: DehydratedFile[]
  batchContext?: BatchContext
  contextSnippets?: ContextSnippet[]
  dispatchTier: DispatchTier
  reviewPayload?: ReviewPayload | SkeletonPayload
  reviewComments?: ReviewComment[]
  /** 加载的团队规范 */
  activeRules?: ReviewRule[]
}