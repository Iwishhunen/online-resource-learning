import type { ReviewComment } from '@review/shared'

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
export async function reviewWithLLM(systemPrompt: string): Promise<ReviewComment[]> {
  const cfg = getConfig()
  if (!cfg.apiKey) {
    console.warn('[LLM] ⚠️ 未配置 API Key，跳过 LLM 调用')
    return []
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
      return []
    }

    const data: any = await response.json()
    const rawContent = data.choices?.[0]?.message?.content || ''

    console.log(`[LLM] 原始响应长度: ${rawContent.length} 字符`)

    // 尝试从响应中提取 JSON
    const comments = parseLLMResponse(rawContent)
    console.log(`[LLM] 解析结果: ${comments.length} 条有效评论`)

    return comments
  } catch (err) {
    console.error('[LLM] 调用出错:', err)
    return []
  }
}

/**
 * 解析 LLM 响应，支持多种输出格式
 */
function parseLLMResponse(content: string): ReviewComment[] {
  if (!content || content.trim() === '') {
    console.warn('[LLM] 响应为空')
    return []
  }

  let json: any

  try {
    // 尝试直接解析
    json = JSON.parse(content)
  } catch {
    // 尝试从 Markdown 代码块中提取 JSON
    const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/)
    if (jsonMatch) {
      try {
        json = JSON.parse(jsonMatch[1].trim())
      } catch {
        console.warn('[LLM] 无法从代码块中解析 JSON')
        return []
      }
    } else {
      // 尝试查找 JSON 数组
      const arrayMatch = content.match(/\[[\s\S]*\]/)
      if (arrayMatch) {
        try {
          json = JSON.parse(arrayMatch[0])
        } catch {
          console.warn('[LLM] 无法从响应中提取 JSON 数组')
          return []
        }
      } else {
        console.warn('[LLM] 响应中未找到 JSON 内容')
        return []
      }
    }
  }

  // 标准化为数组
  let items: any[] = []
  if (Array.isArray(json)) {
    items = json
  } else if (json.reviews && Array.isArray(json.reviews)) {
    items = json.reviews
  } else if (json.comments && Array.isArray(json.comments)) {
    items = json.comments
  } else if (json.issues && Array.isArray(json.issues)) {
    items = json.issues
  } else {
    // 可能是单个对象，包裹成数组
    const keys = Object.keys(json)
    if (keys.length > 0 && typeof json[keys[0]] === 'object') {
      // 找第一个数组字段
      for (const key of keys) {
        if (Array.isArray(json[key])) {
          items = json[key]
          break
        }
      }
    }
  }

  if (items.length === 0) {
    console.log('[LLM] 模型认为无审查问题，返回空结果')
    return []
  }

  // 映射字段名（兼容多种命名风格）
  return items.map((item: any) => ({
    filePath: item.file_path || item.filePath || item.path || item.file || item.filename || '',
    line: item.line || item.line_number || item.lineno || item.start_line || 0,
    severity: mapSeverity(item.severity || item.level || item.type || item.rating || 'Medium'),
    category: mapCategory(item.category || item.cat || item.kind || item.type || '边界缺失'),
    comment: item.comment || item.message || item.issue || item.detail || item.suggestion || item.description || item.title || '',
    suggestionCode: item.suggestion_code || item.suggestionCode || item.code || item.fix || item.recommendation || '',
  })).filter((item) => {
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
      const data: any = await response.json()
      const models = data.data?.map((m: any) => m.id).join(', ') || '未知'
      return { ok: true, message: `连接成功！可用模型: ${models}` }
    } else {
      return { ok: false, message: `连接失败: ${response.status} ${response.statusText}` }
    }
  } catch (err: any) {
    return { ok: false, message: `连接失败: ${err.message}` }
  }
}