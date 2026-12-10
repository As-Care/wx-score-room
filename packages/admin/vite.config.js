import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('/echarts/') || id.includes('/zrender/')) return 'vendor-echarts';
          if (id.includes('/@arco-design/')) return 'vendor-arco';
          if (id.includes('/vue/') || id.includes('/@vue/') || id.includes('/vue-router/')) return 'vendor-vue';
        }
      }
    }
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: true
      }
    }
  }
});
