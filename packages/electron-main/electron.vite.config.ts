import { defineConfig } from 'electron-vite';
import { resolve } from 'path';
import react from '@vitejs/plugin-react';

// electron-vite 配置
// preload 入口与本包 src/preload/index.ts，实现收口在 @code-agent/rpc/preload
export default defineConfig({
  main: {
    build: {
      outDir: resolve(__dirname, 'dist/main'),
      sourcemap: true,
      // dev 模式监听源码改动：重建后由 electron-vite 自动重启 Electron 进程
      // （等效于 electron-vite dev --watch，固化到配置免带 CLI 参数）
      watch: {},
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/index.ts'),
        },
      },
    },
  },
  preload: {
    build: {
      outDir: resolve(__dirname, 'dist/preload'),
      sourcemap: true,
      // 同上：preload 重建后自动刷新窗口
      watch: {},
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
        },
        // 只把 electron 当外部依赖，其余全部打包进单文件：
        // 沙箱化 preload 不能 require 外部包（sandbox: true 的前置条件）
        external: ['electron'],
        output: {
          format: 'cjs',
          entryFileNames: 'index.js',
        },
      },
      // electron-vite 默认把 dependencies 外部化；把 rpc 包排除后才会被打进单文件
      externalizeDeps: { exclude: ['@code-agent/rpc'] },
    },
  },
  renderer: {
    // React Fast Refresh 依赖此插件；缺它则 HMR 退化为整页刷新，组件状态丢失
    plugins: [react()],
    root: resolve(__dirname, '../web'),
    resolve: {
      // 与 web 包 vite.config.ts / tsconfig paths 保持一致（electron-vite renderer 不继承 web 包配置）
      alias: { '@': resolve(__dirname, '../web/src') },
    },
    build: {
      outDir: resolve(__dirname, 'dist/renderer'),
      sourcemap: true,
      rollupOptions: {
        input: {
          index: resolve(__dirname, '../web/index.html'),
        },
      },
    },
    server: {
      port: 5173,
    },
  },
});
