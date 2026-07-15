/**
 * 环境检测工具
 * 判断当前页面运行在 WPS 客户端的哪种容器中
 */

export type ContainerType = 'web2' | 'web1' | 'browser'

/** 获取当前容器环境 */
export function getCurrentContainer(): ContainerType {
  if (typeof window === 'undefined') return 'browser'
  if (window.Extention || window.parent?.Extention) return 'web2'
  if ('cefQuery' in window || 'wpsQuery' in window) return 'web1'
  return 'browser'
}

/** 容器环境对应的中文标签 */
export const CONTAINER_LABELS: Record<ContainerType, string> = {
  web2: 'Web2 容器（Extention）',
  web1: 'Web1 容器（cefQuery）',
  browser: '普通浏览器'
}
