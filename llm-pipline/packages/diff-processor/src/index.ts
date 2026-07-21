/**
 * diff-processor 入口
 *
 * 导出 L1-L4 全部模块，供上层 Pipeline 串联调用
 */

export { filterFiles, getFilterStats } from './l1-filter.js'
export type { FilteredFile } from '@review/shared'

export {
  dehydrateFiles,
  computeStructHash,
  getDehydrateStats,
} from './l2-dehydrate.js'
export type { DehydratedFile } from '@review/shared'

export {
  clusterChanges,
  isLargeScaleChange,
  determineChangeIntensity,
} from './l3-cluster.js'
export type { BatchContext, ChangeIntensity } from '@review/shared'

export {
  determineTier,
  estimateTokenCount,
  calculateTotalTokens,
  buildReviewPayload,
  buildSkeletonPayload,
  getTierPromptInstruction,
} from './l4-dispatcher.js'
export type { DispatchTier, ReviewPayload, SkeletonPayload } from '@review/shared'