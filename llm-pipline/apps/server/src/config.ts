/**
 * AI Code Review - 配置
 */

export const config = {
  // 服务端口
  port: parseInt(process.env.PORT || '3000', 10),

  // GitLab 配置
  gitlab: {
    baseUrl: process.env.GITLAB_URL || 'https://gitlab.com',
    accessToken: process.env.GITLAB_TOKEN || '',
    webhookSecret: process.env.GITLAB_WEBHOOK_SECRET || '',
  },

  // APIHub 连接器 ID（用于 GitLab 集成）
  apihub: {
    gitlabConnectorId: process.env.APIHUB_GITLAB_CONNECTOR_ID || '',
  },

  // LLM 配置（默认 DeepSeek）
  llm: {
    endpoint: process.env.LLM_API_ENDPOINT || 'https://api.deepseek.com',
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || 'deepseek-chat',
  },

  // 项目根目录（用于加载 .ai-review-rules.yml）
  repoRoot: process.env.REPO_ROOT || process.cwd(),
}