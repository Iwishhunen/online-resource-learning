import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  // 端内联调时，页面通过 clientweb.docer.wps.cn/online-resource/demo-jsapi/ 访问
  // base 确保所有资源路径都带上这个前缀，与 Whistle 代理规则匹配
  base: '/online-resource/app-lab/ai-material-library/',
  server: {
    port: 3000,
    host: '0.0.0.0',  // 监听所有网络接口，允许 Whistle 通过局域网 IP 连接
    open: true
  }
})
