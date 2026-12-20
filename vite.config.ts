import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import electron from 'vite-plugin-electron'
import { builtinModules } from 'module'
import path from 'path'

/**
 * v1.4.20 修订：给 index.html 注入构建时间戳（ISO）。
 * 主进程用它判断「同版本号重发」时包内渲染层与 OTA 缓存谁更新（见 electron/otaUpdater.ts）。
 */
function buildStampPlugin(): Plugin {
  const stamp = new Date().toISOString()
  return {
    name: 'bilimusic-build-stamp',
    transformIndexHtml(html) {
      return html.replace('</head>', `    <meta name="bilimusic-build" content="${stamp}" />\n  </head>`)
    },
  }
}

// 主进程需外部化的运行时依赖：含动态 require / 读取自身资源，不能被 esbuild 打进 main.js，
// 由 electron-builder 以生产依赖纳入包内。
const electronExternals = [
  'electron',
  'electron-updater',
  'ffmpeg-static',
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
]

// Capacitor / 移动端构建：设置 CAPACITOR 环境变量时跳过 electron 插件，
// 只产出纯 Web 渲染层产物（供 Android WebView 使用）。
const useElectron = !process.env.CAPACITOR

export default defineConfig({
  plugins: [
    buildStampPlugin(),
    react(),
    tailwindcss(),
    ...(useElectron
      ? [
          electron([
            {
              entry: 'electron/main.ts',
              vite: {
                build: {
                  rollupOptions: {
                    external: electronExternals,
                  },
                },
              },
            },
          ]),
        ]
      : []),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  base: './',
  server: {
    port: 5173,
  },
})
