import { createRouter, createWebHashHistory } from 'vue-router'
import Home from '@/views/Home.vue'

/**
 * 路由配置
 * 使用 hash 模式，避免 WPS 客户端 webview 中 history 模式的路由问题
 */
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      name: 'home',
      component: Home
    }
  ]
})

export default router
