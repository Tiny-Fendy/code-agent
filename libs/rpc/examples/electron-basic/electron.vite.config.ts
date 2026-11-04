import { defineConfig, externalizeDepsPlugin } from 'electron-vite';

// 示例刻意不打包 @code-agent/rpc：主进程 / preload 直接消费已构建的 dist，
// 同时验证包的 ESM / CJS 双格式导出（Inspector 面板也依赖包内的 preload.cjs）
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {},
});
