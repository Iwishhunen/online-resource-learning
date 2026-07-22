import './dotenv.js'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import Router from 'koa-router'
import { config } from './config.js'
import { runPipeline } from './pipeline.js'
import { testConnection } from '@review/review-engine'
import { listReviewRecords, getReviewRecord } from './storage.js'
import { savePromptVersion, listPromptVersions, getPromptVersion, rollbackPrompt } from './prompt-store.js'
import type { ReviewInput, FileDiff } from '@review/shared'

const app = new Koa()
const router = new Router()

// ============================================================
// 安全中间件（反向代理替代方案）
// ============================================================

// IP 白名单（可选，设置后只允许指定 IP 访问）
const ALLOWED_IPS = (process.env.ALLOWED_IPS || '').split(',').filter(Boolean)

// 简易请求频率限制（内存计数）
const rateLimitMap = new Map<string, { count: number; resetAt: number }>()
const RATE_LIMIT = parseInt(process.env.RATE_LIMIT || '100', 10)  // 每分钟最大请求数
const RATE_WINDOW = 60 * 1000  // 1 分钟窗口

app.use(async (ctx, next) => {
  // IP 白名单
  if (ALLOWED_IPS.length > 0) {
    const ip = ctx.ip || ctx.request.ip
    if (!ALLOWED_IPS.includes(ip)) {
      ctx.status = 403
      ctx.body = { error: 'IP 不在白名单中' }
      return
    }
  }

  // 频率限制
  const key = ctx.ip || 'unknown'
  const now = Date.now()
  let entry = rateLimitMap.get(key)
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + RATE_WINDOW }
    rateLimitMap.set(key, entry)
  }
  entry.count++
  if (entry.count > RATE_LIMIT) {
    ctx.status = 429
    ctx.body = { error: '请求过于频繁，请稍后再试' }
    return
  }

  // 安全响应头
  ctx.set('X-Content-Type-Options', 'nosniff')
  ctx.set('X-Frame-Options', 'DENY')
  ctx.set('X-XSS-Protection', '1; mode=block')

  await next()
})

// 请求体大小限制
app.use(bodyParser({
  jsonLimit: '5mb',
}))

// CORS 保护：只允许本地访问
app.use(async (ctx, next) => {
  const origin = ctx.headers.origin
  if (origin && !origin.startsWith('http://localhost') && !origin.startsWith('http://127.0.0.1')) {
    ctx.status = 403
    ctx.body = { error: '跨域请求被拒绝' }
    return
  }
  await next()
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
 * 需验证 GitLab Secret Token 防止伪造请求
 */
router.post('/webhook/gitlab', async (ctx) => {
  // 验证 GitLab Webhook Secret Token
  const secret = config.gitlab.webhookSecret
  const token = ctx.headers['x-gitlab-token']
  if (secret && token !== secret) {
    console.warn(`[Webhook] 拒绝未授权的请求`)
    ctx.status = 403
    ctx.body = { error: 'Invalid webhook secret' }
    return
  }

  const event = ctx.headers['x-gitlab-event']
  interface GitLabBody {
    project?: { path_with_namespace?: string; id?: number }
    object_attributes?: { source_branch?: string; target_branch?: string; last_commit?: { message?: string }; title?: string; iid?: number }
  }
  const body = ctx.request.body as GitLabBody
  const mr = body.object_attributes

  // 仅处理 Merge Request Hook
  if (event !== 'Merge Request Hook') {
    ctx.body = { message: '忽略非 MR 事件', event }
    return
  }

  if (!mr) {
    ctx.status = 400
    ctx.body = { error: '缺少 object_attributes' }
    return
  }

  // 构建 ReviewInput（限制字段长度防注入）
  const input: ReviewInput = {
    repoName: sanitizeInput(body.project?.path_with_namespace) || 'unknown',
    sourceBranch: sanitizeInput(mr.source_branch),
    targetBranch: sanitizeInput(mr.target_branch),
    commitMessage: sanitizeForPrompt(sanitizeInput(mr.last_commit?.message || '')),
    title: sanitizeInput(mr.title).slice(0, 200),
    files: [],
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
 * 输入消毒：移除不可见控制字符，限制长度
 */
function sanitizeInput(input: unknown): string {
  if (typeof input !== 'string') return String(input || '')
  return input.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').trim()
}

/**
 * 对进入 System Prompt 的内容做更严格的消毒
 * 防止 Prompt Injection 攻击
 */
function sanitizeForPrompt(input: string): string {
  return input
    .replace(/[<>]/g, '')       // 移除 XML/HTML 标签字符
    .replace(/```/g, '')        // 移除代码块标记
    .replace(/#{1,6}\s/g, '')   // 移除 Markdown 标题
    .slice(0, 500)              // 限制长度
}

/**
 * 手动触发审查（调试用）
 * 带输入 Schema 校验防止恶意 payload
 */
router.post('/review/run', async (ctx) => {
  interface ReviewBody {
    repoName?: string
    sourceBranch?: string
    targetBranch?: string
    commitMessage?: string
    title?: string
    files?: Array<{ filePath?: string; extension?: string; oldContent?: string; newContent?: string; status?: string }>
    mergeRequestIid?: number
    projectId?: number
  }
  const body = ctx.request.body as ReviewBody

  // 输入校验
  if (!body || typeof body !== 'object') {
    ctx.status = 400
    ctx.body = { error: '请求体必须是 JSON 对象' }
    return
  }
  if (!body.repoName || typeof body.repoName !== 'string') {
    ctx.status = 400
    ctx.body = { error: '缺少必填字段: repoName (string)' }
    return
  }
  if (!Array.isArray(body.files) || body.files.length === 0) {
    ctx.status = 400
    ctx.body = { error: '缺少必填字段: files (非空数组)' }
    return
  }
  // 限制文件数量防止滥用
  if (body.files.length > 500) {
    ctx.status = 400
    ctx.body = { error: 'files 数量不能超过 500' }
    return
  }

  const input: ReviewInput = {
    repoName: sanitizeInput(body.repoName).slice(0, 200),
    sourceBranch: sanitizeInput(body.sourceBranch || ''),
    targetBranch: sanitizeInput(body.targetBranch || ''),
    commitMessage: sanitizeForPrompt(sanitizeInput(body.commitMessage || '')),
    title: sanitizeInput(body.title || '').slice(0, 200),
    files: (body.files || []).slice(0, 500).map((f) => ({
      filePath: sanitizeInput(f.filePath).slice(0, 500),
      extension: sanitizeInput(f.extension || ''),
      oldContent: typeof f.oldContent === 'string' ? f.oldContent.slice(0, 10000) : null,
      newContent: typeof f.newContent === 'string' ? f.newContent.slice(0, 10000) : null,
      status: (sanitizeInput(f.status || 'modified') as FileDiff['status']),
    })),
    mergeRequestIid: body.mergeRequestIid,
    projectId: body.projectId,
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
 * 查看 Pipeline 配置（不暴露敏感信息）
 */
router.get('/config', (ctx) => {
  ctx.body = {
    port: config.port,
    gitlab: { baseUrl: config.gitlab.baseUrl },
    llm: { model: config.llm.model },
    apihub: { gitlabConnectorId: config.apihub.gitlabConnectorId ? '已配置' : '未配置' },
  }
})

/**
 * 查看审查历史列表
 */
router.get('/history', (ctx) => {
  const limit = parseInt(ctx.query.limit as string) || 20
  ctx.body = listReviewRecords(limit)
})

/**
 * 查看单条审查记录详情
 */
router.get('/history/:id', (ctx) => {
  const record = getReviewRecord(ctx.params.id)
  if (!record) {
    ctx.status = 404
    ctx.body = { error: '记录不存在' }
    return
  }
  ctx.body = record
})

/**
 * 查看 Prompt 版本历史
 */
router.get('/prompts', (ctx) => {
  ctx.body = listPromptVersions()
})

/**
 * 查看指定版本的 Prompt
 */
router.get('/prompts/:version', (ctx) => {
  const data = getPromptVersion(ctx.params.version)
  if (!data) {
    ctx.status = 404
    ctx.body = { error: '版本不存在' }
    return
  }
  ctx.body = data
})

/**
 * 回滚到指定 Prompt 版本
 */
router.post('/prompts/:version/rollback', (ctx) => {
  const ok = rollbackPrompt(ctx.params.version)
  if (!ok) {
    ctx.status = 404
    ctx.body = { error: '版本不存在' }
    return
  }
  ctx.body = { message: `已回滚到版本 ${ctx.params.version}` }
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
  console.log(`⚙️  配置查看: GET /config`)
  console.log(`📋 审查历史: GET /history`)
  console.log(`📝 Prompt 版本: GET /prompts`)

  // 保存当前 Prompt 版本
  import('@review/review-engine').then(({ buildMasterPrompt }) => {
    const samplePrompt = buildMasterPrompt({
      tier: 1,
      riskLevel: 'High',
      contextSnippets: '',
      activeRules: [],
      reviewPayload: { metadata: { repoName: 'sample', sourceBranch: '', targetBranch: '', totalFilesChanged: 0, totalSemanticActions: 0, changeIntensity: 'DAILY_PATCH' }, batchContext: { aggregatedPatterns: [], developerProvidedIntent: '', riskFocus: '' }, fileChanges: [] },
      tierInstruction: '标准审查模式',
    })
    savePromptVersion(samplePrompt, '服务启动时自动保存')
    console.log(`📝 Prompt 版本已保存\n`)
  }).catch(() => {})
})