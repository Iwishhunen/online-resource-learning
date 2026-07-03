

## 一、项目简介

本项目是一个独立的 WPS 客户端 JSAPI 调用 Demo，用于演示如何在 Vue 3 项目中调用 WPS 客户端 JSAPI 获取用户信息。

**技术栈**：Vue 3.5 + TypeScript + Vite 6

**核心能力**：自动识别 Web1/Web2 容器环境，调用对应的 JSAPI 接口。

------

## 二、本地开发环境搭建

### 安装依赖

```
cd demo-jsapi
npm install
```

### 启动开发服务器

```
npm run dev
```

服务启动后默认监听 `http://localhost:3000`，浏览器自动打开。

### vite.config.ts 关键配置

```
export default defineConfig({
  plugins: [vue()],
  // 端内联调时，页面通过 clientweb.docer.wps.cn/online-resource/app-lab/ai-material-library/ 访问
  // base 确保所有资源路径都带上这个前缀，与 Whistle 代理规则匹配
  base: '/online-resource/app-lab/ai-material-library/',
  server: {
    port: 3000,
    host: '0.0.0.0',  // 监听所有网络接口，允许 Whistle 通过局域网 IP 连接
    open: true
  }
})
```

**配置说明**：

- `base`：设置为与 WPS 客户端 webview 中线上路径一致的前缀，确保 Whistle 代理后资源路径正确。
- `host: '0.0.0.0'`：监听所有网络接口，解决 Vite 默认只监听 IPv6（`[::1]`）导致 Whistle 用 IPv4 连接失败的问题。

------

## 三、Whistle 代理配置

### 安装并启动 Whistle

```
npm install -g whistle
w2 start
```

浏览器打开 `http://127.0.0.1:8899` 进入 Whistle 管理面板。

### 配置代理规则

在 Whistle 面板 Rules页签中添加：

```
# 将素材库线上路径代理到本地 Demo（端口从 5173 改为 3000）
clientweb.docer.wps.cn/online-resource/app-lab/ai-material-library/ http://10.x.x.x:3000/online-resource/app-lab/ai-material-library/
```

> ⚠️ 将 `10.x.x.x` 替换为你本机的局域网 IP（通过 `ipconfig` 查看）。

***\*注意\****：如果同时需要联调 AI 素材库项目（端口 5173），需要用不同的源路径区分两个项目，避免同一条规则指向两个目标导致冲突。

### WebSocket 代理（可选）

如果需要 Vite HMR 热更新：

```
clientweb.docer.wps.cn/pfws ws://localhost:3000/ws
```

> 多个项目同时联调时，WebSocket 代理只保留一个即可，不影响页面加载。

------

## 四、WPS 客户端系统代理设置

### Windows 设置路径

***\*设置 → 网络和 Internet → 代理 → 手动设置代理\****：

- 地址：`127.0.0.1`
- 端口：`8899`

设置后，WPS 客户端的所有 webview 请求都会经过 Whistle。

### 安装 HTTPS 证书（如需要）

如果 WPS 客户端 webview 走 HTTPS：

1. 浏览器打开 `http://127.0.0.1:8899`
2. 顶部菜单 ***\*HTTPS\**** → 下载 rootCA.crt
3. 双击安装，存储位置选「受信任的根证书颁发机构」

------

## 五、WPS 客户端内验证

**在WPS客户端：**

**登陆其他账号->右上角设置->http代理**

### 验证环境检测

页面加载后应显示：

- ***\*环境信息\****：「Web2 容器（Extention）」
- ***\*按钮可点击\****：点击「获取用户信息」后显示用户数据

如果显示「普通浏览器」，说明不在 WPS 客户端 webview 中运行。

------

## 六、常见问题排查

| ***\*问题\****            | ***\*原因\****              | ***\*解决方案\****                                           |
| ------------------------- | --------------------------- | ------------------------------------------------------------ |
| 页面白屏 / 资源 404       | Vite `base` 配置不匹配      | 确认 `base` 与代理路径前缀一致，重启 `npm run dev`           |
| `ECONNREFUSED` 连接被拒绝 | Vite 只监听了 IPv6 / 未启动 | 确认 `host: '0.0.0.0'`，确认 `npm run dev` 已运行            |
| 显示「普通浏览器」        | 未在 WPS 客户端内打开       | 确认是在 WPS 客户端 webview 中运行，不是普通浏览器           |
| Whistle 抓不到请求        | 系统代理未生效              | 检查 Windows 代理设置，确认端口 8899                         |
| HTTPS 证书错误            | 根证书未安装                | 在 Whistle 面板下载并安装根证书                              |
| JSAPI 调用返回错误        | `code` 字段为 boolean 类型  | WPS JSAPI 的 `code` 是布尔值（`true`=成功，`false`=失败），不是数字 |

------

## 七、JSAPI 调用原理

WPS 客户端向 webview 注入全局对象，提供原生能力调用：

### Web2 容器（Extention）

注入 `window.Extention` 对象，通过属性链同步调用：

```
const res = window.Extention.Account.CurrentAccount.getUserInfo()
if (res.code) {
  // res.code 为 true 表示成功
  console.log(res.result)
}
```

### Web1 容器（cefQuery / wpsQuery）

注入 `window.cefQuery` / `window.wpsQuery` 方法，通过 Base64 编码的 JSON 请求异步调用：

```
window.cefQuery({
  request: `fromJSAsynCallBase64("${base64Encode(JSON.stringify(params))}")`
})
```

### 注意事项

- WPS JSAPI 的 `code` 字段是 ***\*boolean 类型\****（`true`=成功），不是数字
- Web1 容器的回调函数必须注册到与 `cefQuery` 相同的 window 对象上
- 跨域 iframe 中访问 `window.parent` 可能抛出 `SecurityError`，需要 try-catch

------

## 八、项目文件结构

```
demo-jsapi/
├── index.html            # 入口 HTML
├── package.json          # 项目依赖与脚本
├── vite.config.ts        # Vite 构建配置（含 base 和 host 配置）
├── tsconfig.json         # TypeScript 配置
├── env.d.ts              # WPS Extention 全局类型声明
├── src/
│   ├── main.ts           # Vue 应用入口
│   └── App.vue           # JSAPI Demo 组件（环境检测 + Web1/Web2 调用）
└── README.md             # 项目说明
```
