import type {
  ReviewPayload,
  SkeletonPayload,
  DispatchTier,
  ReviewRule,
  RiskLevel,
  ReviewComment,
} from '@review/shared'

/**
 * Master Prompt 构建器
 *
 * 根据文档中的 Prompt 骨架，将清洗后的代码、上下文和规则融合为
 * 发送给大模型的高度结构化 System Prompt
 */

/**
 * 构建完整的 System Prompt
 */
export function buildMasterPrompt(params: {
  tier: DispatchTier
  riskLevel: RiskLevel
  contextSnippets: string
  activeRules: ReviewRule[]
  reviewPayload: ReviewPayload | SkeletonPayload
  tierInstruction: string
}): string {
  const { tier, riskLevel, contextSnippets, activeRules, reviewPayload, tierInstruction } = params

  // 序列化审查 Payload
  const payloadStr = JSON.stringify(reviewPayload, null, 2)

  // 序列化团队规则
  const rulesStr = activeRules.map((r) => `- ${r.pattern}: ${r.description}`).join('\n')

  return `# Role
你是一个极其严苛的全栈资深架构师。你的任务是审查以下代码变更，重点关注架构安全性与边界条件。

# 职责边界（严格遵守）
- 你**不需要**检查语法错误、缩进、分号、未使用变量等基础规范问题
- 这些基础问题已由 Husky、lint-staged、SonarQube 等传统工具在流水线中前置拦截
- 请将 **100% 的注意力** 强制集中于以下深层逻辑漏洞：
  - 并发竞争（Race Condition）
  - 内存泄漏（Memory Leak）
  - 异常未捕获（Unhandled Exception）
  - 边界条件缺失（Missing Edge Case）
  - 架构向下兼容性（Backward Compatibility）
  - 安全漏洞（Security Vulnerability）

# Context & Scope
- 技术栈：Vue3 (SSR), TypeScript, Koa2, KDesign
- 风险定级：[${riskLevel === 'High' ? 'High Risk' : 'Low Risk'}]${riskLevel === 'High' ? ' - 涉及底层 packages 变更，请严格校验向下兼容性' : ' - 常规变更，聚焦逻辑正确性'}
- 补充上下文：以下是受本次变更影响的上游调用片段，请结合审查：
${contextSnippets || '（未触发上下文增强）'}

# Team Rules
请严格按照以下团队规范进行审查，违背规范的代码必须标记为严重错误：
${rulesStr || '（未配置团队规范）'}

# Diff Payload
以下是经过脱水处理的代码语义操作与伪代码，请进行深度审查：
${payloadStr}

# Tier Instruction
${tierInstruction}

# Constraint & Output Format
1. 保持克制：如果没有发现实质性逻辑错误或安全漏洞，禁止输出无关注释建议，直接返回空数组 []。
2. 格式要求：你的输出必须是纯净的 JSON 数组，禁止包含任何 Markdown 标记，Schema 如下：
[
  {
    "file_path": "string (必须精确对应提供的文件路径)",
    "line": "number (触发漏洞的具体行号)",
    "severity": "Enum('High', 'Medium')",
    "category": "Enum('并发竞争', '内存泄漏', '边界缺失', '向下兼容性', '安全漏洞')",
    "comment": "string (直接指出问题，无需客套)",
    "suggestion_code": "string (提供修复代码片段，若无则为空)"
  }
]`
}

/**
 * 校验 LLM 返回的 JSON 是否符合 ReviewComment 格式
 */
export function validateReviewOutput(json: any): ReviewComment[] {
  if (!Array.isArray(json)) {
    throw new Error('LLM 输出格式错误：期望 JSON 数组，实际收到 ' + typeof json)
  }

  const validSeverities = ['High', 'Medium']
  const validCategories = ['并发竞争', '内存泄漏', '边界缺失', '向下兼容性', '安全漏洞']

  return json.filter((item: any) => {
    // 基本字段校验
    if (!item.file_path || typeof item.file_path !== 'string') return false
    if (!item.line || typeof item.line !== 'number') return false
    if (!validSeverities.includes(item.severity)) return false
    if (!validCategories.includes(item.category)) return false
    if (!item.comment || typeof item.comment !== 'string') return false

    return true
  }).map((item: any) => ({
    filePath: item.file_path,
    line: item.line,
    severity: item.severity as ReviewComment['severity'],
    category: item.category as ReviewComment['category'],
    comment: item.comment,
    suggestionCode: item.suggestion_code || '',
  }))
}