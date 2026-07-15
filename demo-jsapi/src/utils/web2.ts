/**
 * Web2 容器 JSAPI 调用封装
 * Web2 通过 window.Extention 对象直接调用客户端 API
 */

/** 获取 Extention 对象（优先当前窗口，其次父窗口） */
function getExtention(): WpsExtention | undefined {
  try {
    return window.Extention ?? window.parent?.Extention
  } catch {
    // 跨域 iframe 访问 window.parent 会抛 SecurityError
    return undefined
  }
}

/** 调用 Web2 容器的 getUserInfo */
export function web2GetUserInfo(): UserInfo {
  const ext = getExtention()
  if (!ext) throw new Error('Extention 对象不存在')

  const res = ext.Account.CurrentAccount.getUserInfo()

  // 调试日志：展示 WPS 客户端返回的完整数据结构，便于排查问题
  console.log('[JSAPI Demo] getUserInfo 完整响应:', JSON.stringify(res, null, 2))

  if (!res || !res.code) {
    throw new Error(res?.errormsg || `Web2 调用失败, code=${res?.code}`)
  }

  return res.result as UserInfo
}
