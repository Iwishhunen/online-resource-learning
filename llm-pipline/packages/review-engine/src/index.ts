/**
 * review-engine 入口
 *
 * 审查引擎 — 规范注入 + Master Prompt + LLM 调用 + 输出校验
 */

export { loadRulesFile, matchRulesForFile } from './rules-loader.js'
export type { ReviewRule } from '@review/shared'

export { buildMasterPrompt, validateReviewOutput, validateStructuredOutput, toReviewComments } from './prompt-builder.js'
export type { StructuredReviewOutput } from '@review/shared'
export type { ReviewComment } from '@review/shared'

export { reviewWithLLM, testConnection } from './llm-client.js'