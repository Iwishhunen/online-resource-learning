import type { ReviewComment } from '@review/shared'

/** DeepSeek API 响应结构 */
interface LLMResponse {
  choices: Array<{ message: { content: string } }>
}

/** 解析后的审查项（原始格式） */
interface ReviewItem {
  file_path?: string
  filePath?: string
  path?: string
  file?: string
  filename?: string
  line?: number
  line_number?: number
  lineno?: number
  start_line?: number
  severity?: string
  level?: string
  type?: string
  rating?: string
  category?: string
  cat?: string
  kind?: string
  comment?: string
  message?: string
  description?: string
  issue?: string
  detail?: string
  suggestion?: string
  title?: string
  suggestion_code?: string
  suggestionCode?: string
  code?: string
  fix?: string
  recommendation?: string
}

/**
 * LLM 客户端
 *
 * 支持兼容 OpenAI 格式的任意 API（DeepSeek、MiMo、通义千问等）
 */

/**
 * 获取 LLM 配置（动态读取 process.env，支持运行时变更）
 * 包含 SSRF 防护：只允许访问白名单中的 API 地址
 */
function getConfig() {
  let endpoint = process.env.LLM_API_ENDPOINT || 'https://api.deepseek.com'

  // SSRF 防护：校验 endpoint 必须是 HTTPS 且在白名单中
  const ALLOWED_HOSTS = [
    'api.deepseek.com',
    'api.mimo.mi.com',
    'platform.xiaomimimo.com',
    'comate.wps.cn',
  ]
  try {
    const url = new URL(endpoint)
    if (url.protocol !== 'https:') {
      console.warn(`[LLM] SSRF 防护: 拒绝非 HTTPS 地址: ${endpoint}`)
      endpoint = 'https://api.deepseek.com'
    }
    if (!ALLOWED_HOSTS.includes(url.hostname)) {
      console.warn(`[LLM] SSRF 防护: ${url.hostname} 不在白名单中，回退到默认`)
      endpoint = 'https://api.deepseek.com'
    }
  } catch {
    endpoint = 'https://api.deepseek.com'
  }

  return {
    endpoint,
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || 'deepseek-chat',
    temperature: 0.1,
  }
}

/**
 * 调用 LLM 进行代码审查
 */
export async function reviewWithLLM(systemPrompt: string): Promise<unknown> {
  const cfg = getConfig()
  if (!cfg.apiKey) {
    console.warn('[LLM] ⚠️ 未配置 API Key，跳过 LLM 调用')
    return null
  }

  console.log(`[LLM] 调用模型: ${cfg.model}`)
  console.log(`[LLM] 接口地址: ${cfg.endpoint}`)
  console.log(`[LLM] System Prompt 长度: ${systemPrompt.length} 字符`)

  try {
    const response = await fetch(`${cfg.endpoint}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: '请对以上代码变更进行审查，只输出 JSON 格式的审查结果。' },
        ],
        temperature: cfg.temperature,
        max_tokens: 4096,
      }),
    })

    if (!response.ok) {
      const errorText = await response.text()
      console.error(`[LLM] API 调用失败 [${response.status}]: ${errorText}`)
      return null
    }

    const data = (await response.json()) as LLMResponse
    const rawContent = data.choices?.[0]?.message?.content || ''

    console.log(`[LLM] 原始响应长度: ${rawContent.length} 字符`)

    // 尝试解析 JSON
    const parsed = parseRawJSON(rawContent)
    if (parsed) {
      const obj = parsed as Record<string, unknown>
      const issueCount = Array.isArray(obj.issues) ? obj.issues.length : 
                         Array.isArray(parsed) ? parsed.length : 0
      console.log(`[LLM] 解析结果: ${issueCount} 条问题`)
    }
    return parsed

  } catch (err) {
    console.error('[LLM] 调用出错:', err)
    return null
  }
}

/**
 * 解析 LLM 原始响应为 JSON 对象（用于 StructuredReviewOutput）
 */
function parseRawJSON(content: string): unknown {
  if (!content || content.trim() === '') {
    console.warn('[LLM] 响应为空')
    return null
  }

  // 尝试直接解析
  try {
    return JSON.parse(content)
  } catch { /* 继续 */ }

  // 尝试从 Markdown 代码块中提取
  const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (jsonMatch) {
    try {
      return JSON.parse(jsonMatch[1].trim())
    } catch { /* 继续 */ }
  }

  // 尝试查找 JSON 数组
  const arrayMatch = content.match(/\[[\s\S]*\]/)
  if (arrayMatch) {
    try {
      return JSON.parse(arrayMatch[0])
    } catch { /* 继续 */ }
  }

  // 尝试查找 JSON 对象
  const objMatch = content.match(/\{[\s\S]*\}/)
  if (objMatch) {
    try {
      return JSON.parse(objMatch[0])
    } catch { /* 继续 */ }
  }

  console.warn('[LLM] 无法解析 JSON 响应')
  return null
}

/**
 * 解析 LLM 响应，支持多种输出格式（旧版兼容）
 */
function parseLLMResponse(content: string): ReviewComment[] {
  if (!content || content.trim() === '') {
    console.warn('[LLM] 响应为空')
    return []
  }

  let json: unknown

  try {
    json = JSON.parse(content)
  } catch {
    const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/)
    if (jsonMatch) {
      try { json = JSON.parse(jsonMatch[1].trim()) } catch {
        console.warn('[LLM] 无法从代码块中解析 JSON')
        return []
      }
    } else {
      const arrayMatch = content.match(/\[[\s\S]*\]/)
      if (arrayMatch) {
        try { json = JSON.parse(arrayMatch[0]) } catch {
          console.warn('[LLM] 无法从响应中提取 JSON 数组')
          return []
        }
      } else {
        console.warn('[LLM] 响应中未找到 JSON 内容')
        return []
      }
    }
  }

  const obj = json as Record<string, unknown> | unknown[]
  let items: unknown[] = []

  if (Array.isArray(obj)) {
    items = obj
  } else if (typeof obj === 'object' && obj !== null) {
    const map = obj as Record<string, unknown>
    if (Array.isArray(map.reviews)) items = map.reviews
    else if (Array.isArray(map.comments)) items = map.comments
    else if (Array.isArray(map.issues)) items = map.issues
    else {
      for (const key of Object.keys(map)) {
        if (Array.isArray(map[key])) { items = map[key]; break }
      }
    }
  }

  if (items.length === 0) {
    console.log('[LLM] 模型认为无审查问题，返回空结果')
    return []
  }

  // 映射字段名（兼容多种命名风格）
  return items.map((item: unknown) => {
    const r = item as ReviewItem
    return ({
      filePath: r.file_path || r.filePath || r.path || r.filename || '',
      line: r.line ?? r.line_number ?? r.lineno ?? 0,
      severity: mapSeverity(r.severity || r.level || r.type || 'Medium'),
      category: mapCategory(r.category || r.cat || r.kind || '边界缺失'),
      comment: r.comment || r.message || r.description || r.issue || r.detail || r.suggestion || r.title || '',
      suggestionCode: r.suggestion_code || r.suggestionCode || r.code || r.fix || r.recommendation || '',
    })
  }).filter((item) => {
    // 至少要有评论内容
    if (!item.comment) return false
    // 如果没有文件路径，统一标记为 "general"
    if (!item.filePath) item.filePath = 'general'
    return true
  })
}

/**
 * 标准化严重程度
 */
function mapSeverity(val: string): 'High' | 'Medium' {
  const lower = (val || '').toLowerCase()
  if (['high', 'critical', 'blocker', 'error', 'bug', '严重', '紧急'].includes(lower)) {
    return 'High'
  }
  return 'Medium'
}

/**
 * 标准化审查类别
 */
function mapCategory(val: string): ReviewComment['category'] {
  const lower = (val || '').toLowerCase()
  if (lower.includes('并发') || lower.includes('race') || lower.includes('thread')) return '并发竞争'
  if (lower.includes('内存') || lower.includes('leak') || lower.includes('memory')) return '内存泄漏'
  if (lower.includes('边界') || lower.includes('null') || lower.includes('undefined') || lower.includes('edge')) return '边界缺失'
  if (lower.includes('兼容') || lower.includes('break') || lower.includes('compat')) return '向下兼容性'
  if (lower.includes('安全') || lower.includes('security') || lower.includes('xss') || lower.includes('sql')) return '安全漏洞'
  return '边界缺失'
}

/**
 * 连接测试 - 验证 API 配置是否有效
 */
export async function testConnection(): Promise<{
  ok: boolean
  message: string
}> {
  const cfg = getConfig()
  if (!cfg.apiKey) {
    return { ok: false, message: '未配置 API Key，请设置 LLM_API_KEY 环境变量' }
  }

  try {
    const response = await fetch(`${cfg.endpoint}/v1/models`, {
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
      },
    })

    if (response.ok) {
      const data = (await response.json()) as { data?: Array<{ id: string }> }
      const models = data.data?.map((m) => m.id).join(', ') || '未知'
      return { ok: true, message: `连接成功！可用模型: ${models}` }
    } else {
      return { ok: false, message: `连接失败: ${response.status} ${response.statusText}` }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, message: `连接失败: ${msg}` }
  }
}