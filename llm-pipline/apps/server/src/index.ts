import './dotenv.js'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import Router from 'koa-router'
import { config } from './config.js'
import { runPipeline } from './pipeline.js'
import { testConnection } from '@review/review-engine'
import type { ReviewInput, FileDiff } from '@review/shared'

const app = new Koa()
const router = new Router()

// ============================================================
// 中间件
// ============================================================

app.use(bodyParser())

// 错误处理
app.use(async (ctx, next) => {
  try {
    await next()
  } catch (err: any) {
    console.error('[Server] 错误:', err)
    ctx.status = err.status || 500
    ctx.body = {
      error: err.message || 'Internal Server Error',
      stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
    }
  }
})

// ============================================================
// 路由
// ============================================================

/**
 * 健康检查
 */
router.get('/health', async (ctx) => {
  const llmStatus = config.llm.apiKey
    ? { configured: true, endpoint: config.llm.endpoint, model: config.llm.model }
    : { configured: false, hint: '请设置 LLM_API_KEY 环境变量' }

  ctx.body = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    llm: llmStatus,
  }
})

/**
 * 测试 LLM 连接
 */
router.get('/llm/test', async (ctx) => {
  const result = await testConnection()
  ctx.body = result
})

/**
 * GitLab Webhook 接收端点
 *
 * 接收 GitLab Merge Request 的 Webhook 事件，
 * 触发 AI Code Review Pipeline
 */
router.post('/webhook/gitlab', async (ctx) => {
  const event = ctx.headers['x-gitlab-event']
  const body = ctx.request.body as any

  // 仅处理 Merge Request Hook
  if (event !== 'Merge Request Hook') {
    ctx.body = { message: '忽略非 MR 事件', event }
    return
  }

  const mr = body.object_attributes
  if (!mr) {
    ctx.status = 400
    ctx.body = { error: '缺少 object_attributes' }
    return
  }

  // 构建 ReviewInput
  const input: ReviewInput = {
    repoName: body.project?.path_with_namespace || 'unknown',
    sourceBranch: mr.source_branch,
    targetBranch: mr.target_branch,
    commitMessage: mr.last_commit?.message || '',
    title: mr.title,
    files: [], // 需要额外调用 GitLab API 获取 Diff
    mergeRequestIid: mr.iid,
    projectId: body.project?.id,
  }

  console.log(`[Webhook] 收到 MR !${mr.iid}: ${mr.title}`)

  // 异步执行 Pipeline（不阻塞 Webhook 响应）
  runPipeline(input).then((result) => {
    console.log(`[Webhook] MR !${mr.iid} 审查完成: ${result.stats.reviewCount} 条评论`)
  }).catch((err) => {
    console.error(`[Webhook] MR !${mr.iid} 审查失败:`, err)
  })

  ctx.body = {
    message: 'AI Code Review 已启动',
    mergeRequestId: mr.iid,
  }
})

/**
 * 手动触发审查（调试用）
 */
router.post('/review/run', async (ctx) => {
  const input = ctx.request.body as ReviewInput

  if (!input.repoName || !input.files || input.files.length === 0) {
    ctx.status = 400
    ctx.body = { error: '缺少必要参数: repoName, files' }
    return
  }

  console.log(`[Manual] 手动触发审查: ${input.repoName}`)

  const result = await runPipeline(input)

  ctx.body = {
    message: '审查完成',
    stats: result.stats,
    comments: result.context.reviewComments,
  }
})

/**
 * 查看 Pipeline 配置
 */
router.get('/config', (ctx) => {
  ctx.body = {
    port: config.port,
    gitlab: { baseUrl: config.gitlab.baseUrl },
    llm: { model: config.llm.model },
    apihub: { gitlabConnectorId: config.apihub.gitlabConnectorId },
  }
})

// ============================================================
// 启动服务
// ============================================================

app.use(router.routes())
app.use(router.allowedMethods())

app.listen(config.port, () => {
  console.log(`\n🚀 AI Code Review Server 已启动`)
  console.log(`📡 端口: ${config.port}`)
  console.log(`🌐 Webhook: POST /webhook/gitlab`)
  console.log(`🔧 手动触发: POST /review/run`)
  console.log(`💊 健康检查: GET /health`)
  console.log(`⚙️  配置查看: GET /config\n`)
})