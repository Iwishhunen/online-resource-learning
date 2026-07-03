<script setup lang="ts">
import { ref, computed } from 'vue'

// ─── 环境检测 ──────────────────────────

type ContainerType = 'web2' | 'web1' | 'browser'

/** 获取当前容器环境 */
function getCurrentContainer(): ContainerType {
  if (typeof window === 'undefined') return 'browser'
  if (window.Extention || window.parent?.Extention) return 'web2'
  if ('cefQuery' in window || 'wpsQuery' in window) return 'web1'
  return 'browser'
}

const container = getCurrentContainer()

const envLabel = computed(() => {
  const map: Record<ContainerType, string> = {
    web2: 'Web2 容器（Extention）',
    web1: 'Web1 容器（cefQuery）',
    browser: '普通浏览器'
  }
  return map[container]
})

// ─── Web2 JSAPI 调用 ────────────────────────────

function callWeb2GetUserInfo(): unknown {
  let ext: WpsExtention | undefined
  try {
    ext = window.Extention ?? window.parent?.Extention
  } catch {
    // 跨域 iframe 访问 window.parent 会抛 SecurityError
  }
  if (!ext) throw new Error('Extention 对象不存在')
  const res = ext.Account.CurrentAccount.getUserInfo()
  // 调试日志：展示 WPS 客户端返回的完整数据结构，便于排查问题
  console.log('[JSAPI Demo] getUserInfo 完整响应:', JSON.stringify(res, null, 2))
  if (!res || !res.code) throw new Error(res?.errormsg || `Web2 调用失败, code=${res?.code}`)
  return res.result
}

// ─── Web1 JSAPI 调用 ────────────────────────────

/** Base64 编码（UTF-8 安全） */
function utf8Encode(str: string): string {
  return encodeURIComponent(str).replace(/%([0-9A-F]{2})/g, (_, p1) =>
    String.fromCharCode(parseInt(p1, 16))
  )
}

function base64Encode(str: string): string {
  return btoa(utf8Encode(str))
}

/** Base64 解码（UTF-8 安全） */
function base64Decode(str: string): string {
  try {
    return decodeURIComponent(
      atob(str)
        .split('')
        .map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
        .join('')
    )
  } catch {
    return str
  }
}

/** Web1 异步调用封装 */
function web1Exec<T>(method: string, params?: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const callbackName = `JSAPIDemoCallback_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

    // 确定 cefQuery / wpsQuery 所在的窗口，回调必须注册到同一个 window 上
    const isParent = window.parent?.cefQuery || window.parent?.wpsQuery
    const targetWindow = isParent ? window.parent : window

    // 注册全局回调
    ;(targetWindow as Record<string, unknown>)[callbackName] = (responseStr: string) => {
      // 清理回调
      delete (targetWindow as Record<string, unknown>)[callbackName]

      try {
        const decoded = base64Decode(responseStr)
        const response = JSON.parse(decoded)

        if (response?.callstatus === 'ok') {
          let data = response.result ?? response
          if (typeof data === 'string') {
            try { data = JSON.parse(data) } catch { /* 保持原值 */ }
          }
          resolve(data as T)
        } else {
          reject(new Error(response?.errormsg || `Web1 调用失败: ${method}`))
        }
      } catch (err) {
        reject(new Error(`Web1 响应解析失败: ${method} ${err}`))
      }
    }

    // 构造请求参数
    const invokeParams = {
      method,
      params: { ...(params || {}), callback: callbackName },
      callback: callbackName
    }

    const jsonIn = base64Encode(JSON.stringify(invokeParams))
    const requestStr = `fromJSAsynCallBase64("${jsonIn}")`

    // 调用 cefQuery / wpsQuery
    const query = targetWindow.cefQuery ?? targetWindow.wpsQuery
    if (!query) {
      delete (targetWindow as Record<string, unknown>)[callbackName]
      reject(new Error('cefQuery / wpsQuery 不存在'))
      return
    }

    query({ request: requestStr })
  })
}

function web1GetUserInfo(): Promise<unknown> {
  return web1Exec<unknown>('common.account.getUserInfo')
}

// ─── 统一调用入口 ────────────────────

const result = ref('')
const isCalling = ref(false)

async function handleGetUserInfo() {
  if (isCalling.value) return
  isCalling.value = true
  result.value = ''

  try {
    let data: unknown

    if (container === 'web2') {
      data = callWeb2GetUserInfo()
    } else if (container === 'web1') {
      data = await web1GetUserInfo()
    } else {
      const tip = '⚠️ 当前环境不是 WPS 客户端，无法调用 JSAPI。'
        + '\n请在 WPS 客户端的 webview 中运行本项目。'
      result.value = tip
      return
    }

    result.value = JSON.stringify(data, null, 2)
  } catch (err) {
    result.value = `❌ 错误: ${err instanceof Error ? err.message : String(err)}`
  } finally {
    isCalling.value = false
  }
}
</script>

<template>
  <div class="demo-container">
    <h1>WPS JSAPI Demo</h1>
    <p class="env-info">当前环境：<strong>{{ envLabel }}</strong></p>

    <button :disabled="isCalling || container === 'browser'" @click="handleGetUserInfo">
      {{ isCalling ? '调用中...' : '获取用户信息（getUserInfo）' }}
    </button>

    <pre v-if="result" class="result-box">{{ result }}</pre>
  </div>
</template>

<style scoped>
.demo-container {
  max-width: 600px;
  margin: 40px auto;
  padding: 24px;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}

h1 {
  font-size: 24px;
  margin-bottom: 12px;
}

.env-info {
  color: #666;
  margin-bottom: 20px;
}

button {
  padding: 10px 24px;
  font-size: 14px;
  cursor: pointer;
  background: #1677ff;
  color: #fff;
  border: none;
  border-radius: 6px;
  transition: background 0.2s;
}

button:hover:not(:disabled) {
  background: #4096ff;
}

button:disabled {
  background: #ccc;
  cursor: not-allowed;
}

.result-box {
  margin-top: 20px;
  padding: 16px;
  background: #f5f5f5;
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.6;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
