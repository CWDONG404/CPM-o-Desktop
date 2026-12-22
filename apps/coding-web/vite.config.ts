import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 后端（admin-server）地址：API_TARGET 优先（联调临时实例 / 隔离栈），其次沿用 admin-web 的 ADMIN_SERVER_URL，缺省本机 46300
const API_TARGET = process.env.API_TARGET ?? process.env.ADMIN_SERVER_URL ?? 'http://localhost:46300';

// 打包进桌面客户端时由本机服务挂在 /coding-front/ 下（与管理界面同源同端口，见 admin-server mountCodingWebDist）；开发时在根路径
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/coding-front/' : '/',
  plugins: [react()],
  build: {
    chunkSizeWarningLimit: 1300,
    rollupOptions: {
      output: {
        manualChunks: {
          antd: ['antd', '@ant-design/icons'],
          react: ['react', 'react-dom', 'react-router-dom', '@tanstack/react-query'],
        },
      },
    },
  },
  server: {
    port: Number(process.env.PORT ?? 46180),
    strictPort: true,
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true },
      '/ws': { target: API_TARGET, ws: true },
    },
  },
}));
