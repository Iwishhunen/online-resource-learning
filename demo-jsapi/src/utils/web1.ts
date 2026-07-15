/**
 * Web1 容器 JSAPI 调用封装
 * Web1 通过 cefQuery / wpsQuery 异步调用客户端方法
 */

// ─── Base64 编解码（UTF-8 安全） ────────────────────

/** UTF-8 安全编码 */
function utf8Encode(str: string): string {
  return encodeURIComponent(str).replace(/%([0-9A-F]{2})/g, (_, p1) =>
    String.fromCharCode(parseInt(p1, 16))
  )
}

/** Base64 编码 */
export function base64Encode(str: string): string {
  return btoa(utf8Encode(str))
}

/** Base64 解码 */
export function base64Decode(str: string): string {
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

// ─── Web1 异步调用核心 ────────────────────

/** Web1 异步调用封装 */
export function web1Exec<T>(method: string, params?: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const callbackName = `JSAPIDemoCallback_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

    // 确定 cefQuery / wpsQuery 所在的窗口，回调必须注册到同一个 window 上
    const isParent = window.parent?.cefQuery || window.parent?.wpsQuery
    const targetWindow = isParent ? window.parent : window

    // 注册全局回调
    ;(targetWindow as unknown as Record<string, unknown>)[callbackName] = (responseStr: string) => {
      // 清理回调
      delete (targetWindow as unknown as Record<string, unknown>)[callbackName]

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
      delete (targetWindow as unknown as Record<string, unknown>)[callbackName]
      reject(new Error('cefQuery / wpsQuery 不存在'))
      return
    }

    query({ request: requestStr })
  })
}

/** 调用 Web1 容器的 getUserInfo */
export function web1GetUserInfo(): Promise<UserInfo> {
  return web1Exec<UserInfo>('common.account.getUserInfo')
}
