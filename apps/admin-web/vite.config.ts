import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// API 代理目标可用环境变量覆盖（对临时实例/联调库起前端时用，别改这行默认值）
const ADMIN_SERVER_URL = process.env.ADMIN_SERVER_URL ?? 'http://localhost:46300';

export default defineConfig({
  plugins: [react()],
  build: {
    // antd vendor chunk 本体 ~1MB（gzip 330kB），本地管理界面 + 长缓存可接受；
    // 业务代码已按页 lazy 拆分（各页 <10kB）
    chunkSizeWarningLimit: 1300,
    rollupOptions: {
      // 多入口：主界面 + 桌宠页（pet.html → src/pet/，契约 docs/desktop-pet.md §7；admin-server 把 /pet 映射到 dist/pet.html）
      // + 指令操作覆盖层（overlay.html → src/overlay/；admin-server 把 /overlay 映射到 dist/overlay.html）
      input: { main: 'index.html', pet: 'pet.html', overlay: 'overlay.html' },
      output: {
        // vendor 拆分：antd（最大头）与 react 基础设施分 chunk，消除 >500kB 警告
        manualChunks: {
          antd: ['antd', '@ant-design/icons'],
          react: ['react', 'react-dom', 'react-router-dom', '@tanstack/react-query'],
        },
      },
    },
  },
  server: {
    // PORT 供 IDE/预览工具动态分配端口（autoPort）；未设时保持既定 46173
    port: Number(process.env.PORT ?? 46173),
    proxy: {
      '/api': { target: ADMIN_SERVER_URL, changeOrigin: true },
      // 账户提供方的登录回跳：登录完成后系统浏览器被 302 到 <回跳源>/login/callback（路径由提供方写死），回跳源落在本端口时转给 API
      '/login/callback': { target: ADMIN_SERVER_URL, changeOrigin: true },
      '/ws': { target: ADMIN_SERVER_URL, ws: true },
    },
  },
});
