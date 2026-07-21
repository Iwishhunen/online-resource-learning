import type { ReviewComment } from '@review/shared'

/**
 * LLM 客户端
 *
 * 支持两种模式：
 * 1. DeepSeek V3 直连（推荐）— 直接调用 DeepSeek API
 * 2. 兼容 OpenAI 格式的任意 API（可配置 endpoint）
 */

// 读取配置（优先环境变量，有默认值）
const config = {
  // DeepSeek 官方 API
  // 官网: https://platform.deepseek.com
  endpoint: process.env.LLM_API_ENDPOINT || 'https://api.deepseek.com',
  apiKey: process.env.LLM_API_KEY || '',
  model: process.env.LLM_MODEL || 'deepseek-chat',
  // 审查场景用低温度，确保输出稳定
  temperature: 0.1,
}

/**
 * 调用 LLM 进行代码审查
 *
 * @param systemPrompt - 完整的 System Prompt
 * @returns 解析后的审查评论数组
 */
export async function reviewWithLLM(systemPrompt: string): Promise<ReviewComment[]> {
  // 检查是否已配置 API Key
  if (!config.apiKey) {
    console.warn('[LLM] ⚠️ 未配置 API Key，返回模拟空结果')
    console.warn('[LLM] 请设置环境变量 LLM_API_KEY 或 LLM_API_ENDPOINT')
    return []
  }

  console.log(`[LLM] 调用模型: ${config.model}`)
  console.log(`[LLM] 接口地址: ${config.endpoint}`)
  console.log(`[LLM] System Prompt 长度: ${systemPrompt.length} 字符`)

  try {
    const response = await fetch(`${config.endpoint}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages: [
          {
            role: 'system',
            content: systemPrompt,
          },
          {
            role: 'user',
            content: '请对以上代码变更进行审查，输出 JSON 格式的审查结果。',
          },
        ],
        temperature: config.temperature,
        max_tokens: 4096,
        // 强制 JSON 格式输出（DeepSeek 支持）
        response_format: { type: 'json_object' },
      }),
    })

    if (!response.ok) {
      const errorText = await response.text()
      throw new Error(`API 调用失败 [${response.status}]: ${errorText}`)
    }

    const data: any = await response.json()
    const content = data.choices?.[0]?.message?.content || '[]'

    // 解析 JSON 输出
    const parsed = JSON.parse(content)
    const comments = validateAndMap(parsed)

    console.log(`[LLM] 审查完成: ${comments.length} 条评论`)
    return comments
  } catch (err) {
    console.error('[LLM] 调用出错:', err)
    // 出错时返回空结果，不阻塞整个 Pipeline
    return []
  }
}

/**
 * 校验并映射 LLM 返回结果
 */
function validateAndMap(json: any): ReviewComment[] {
  if (!Array.isArray(json)) {
    // 有时模型会直接把结果放在一个对象里
    if (json.reviews && Array.isArray(json.reviews)) {
      json = json.reviews
    } else {
      console.warn('[LLM] 输出格式不是数组，跳过')
      return []
    }
  }

  return json
    .filter((item: any) => {
      return item.file_path && item.line && item.severity && item.comment
    })
    .map((item: any) => ({
      filePath: item.file_path,
      line: item.line,
      severity: item.severity as ReviewComment['severity'],
      category: item.category || '边界缺失',
      comment: item.comment,
      suggestionCode: item.suggestion_code || '',
    }))
}

/**
 * 连接测试 - 验证 API 配置是否有效
 */
export async function testConnection(): Promise<{
  ok: boolean
  message: string
}> {
  if (!config.apiKey) {
    return { ok: false, message: '未配置 API Key，请设置 LLM_API_KEY 环境变量' }
  }

  try {
    const response = await fetch(`${config.endpoint}/v1/models`, {
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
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