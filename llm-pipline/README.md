# AI Code Review 工具

基于 LLM 的自动化代码审查系统，支持 Git Diff 智能过滤、AST 语义脱水、上下文增强和团队规范注入，自动生成结构化审查报告并回写至 GitLab Merge Request。

## 架构

```
GitLab MR Webhook
       ↓
┌─────────────────────────────┐
│      Koa Server             │
│  ┌───────────────────────┐  │
│  │      Pipeline          │  │
│  │  L1 → L2 → L3 → L4   │  │
│  │  → 上下文增强          │  │
│  │  → 审查引擎 → 回写     │  │
│  └───────────────────────┘  │
└─────────────────────────────┘
       ↓
  GitLab MR Inline Comments
```

## 模块

| 包名 | 路径 | 职责 |
|------|------|------|
| shared | packages/shared | 共享类型定义 |
| diff-processor | packages/diff-processor | L1-L4 Diff 过滤与脱水 |
| context-enhancer | packages/context-enhancer | Monorepo 上下文增强 |
| review-engine | packages/review-engine | 审查引擎 + Master Prompt |
| result-writer | packages/result-writer | GitLab 结果回写 |
| server | apps/server | Koa 服务 |

## 快速开始

```bash
# 安装依赖
pnpm install

# 启动开发服务
pnpm dev
```

## 配置

通过环境变量配置：

```bash
# GitLab
GITLAB_URL=https://gitlab.com
GITLAB_TOKEN=your_token

# APIHub 连接器
APIHUB_GITLAB_CONNECTOR_ID=your_connector_id

# LLM
LLM_API_ENDPOINT=https://api.deepseek.com
LLM_API_KEY=your_deepseek_api_key
LLM_MODEL=deepseek-chat

# 服务
PORT=3000
REPO_ROOT=/path/to/repo
```

## API

### POST /webhook/gitlab
接收 GitLab Merge Request Webhook，自动触发审查。

### POST /review/run
手动触发审查（需传入 ReviewInput JSON）。

### GET /health
健康检查。

## 团队规范

在项目根目录维护 `.ai-review-rules.yml`，Pipeline 会根据变更文件路径自动匹配对应的规范规则并注入到 LLM Prompt 中。