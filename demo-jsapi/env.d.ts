/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<object, object, unknown>
  export default component
}

/**
 * WPS 客户端全局类型声明
 * WPS 客户端会向 webview 注入 Extention 对象，提供 JSAPI 调用能力
 */

/** Web2 容器：通过 window.Extention 访问客户端 API */
interface WpsExtention {
  Account: {
    CurrentAccount: {
      /** 获取当前登录用户信息 */
      getUserInfo: () => { code: boolean; errormsg: string; result: unknown }
      /** 检查登录状态 */
      isLoggedIn: () => { code: boolean; errormsg: string; result: { isLoggedIn: boolean } }
      /** 获取登录信息 */
      getLoginInfo: () => { code: boolean; errormsg: string; result: unknown }
    }
    /** 用户登录 */
    login: (params: unknown) => void
    /** 用户登出 */
    logout: (params: unknown) => void
    Privilege: {
      /** 获取已购商品列表 */
      getMerchandises: () => { code: boolean; errormsg: string; result: { merchandises: unknown[] } }
    }
  }
  DocerV2: {
    /** 打开稻壳内嵌页面 */
    openDocerPage: (params: Record<string, string>) => void
    /** 获取编辑器命令 */
    getCommand: (name: string) => { update: () => void; trigger: () => void } | null
    /** 事件监听 */
    addEventListener: (eventName: string, callback: (...args: unknown[]) => void) => void
    /** 移除事件监听 */
    removeEventListener: (eventName: string, callback: (...args: unknown[]) => void) => void
    /** 触发事件 */
    dispatchEvent: (eventName: string, data: unknown) => void
  }
  CopilotEntry: {
    /** 触发 WPS Copilot AI 功能 */
    triggerWPSCopilotAI: (params: { ai_func_key: string; custom_params?: Record<string, string> }) => void
  }
  AppMgr: {
    /** 启动客户端内置应用 */
    runApp: (params: { appId: string }) => void
  }
  Report: {
    /** 数据上报 */
    sendInfo: (eventName: string, data: unknown, probability?: number) => void
  }
}

/** Web1 容器：通过 cefQuery / wpsQuery 调用客户端方法 */
interface CefQueryParams {
  request: string
  onSuccess?: (response: string) => void
  onFailure?: (errorCode: number, errorMessage: string) => void
}

/** 用户信息 */
interface UserInfo {
  uid?: string
  name?: string
  avatar?: string
  [key: string]: unknown
}

interface Window {
  /** Web2 容器注入的客户端 API 对象 */
  Extention?: WpsExtention
  /** Web1 容器注入的查询方法（CEF 框架） */
  cefQuery?: (params: CefQueryParams) => void
  /** Web1 容器注入的查询方法（WPS 框架） */
  wpsQuery?: (params: CefQueryParams) => void
}
