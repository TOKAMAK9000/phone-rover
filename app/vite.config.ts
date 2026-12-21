import { defineConfig } from 'vite'

export default defineConfig({
  // 密钥和设备配置只由后端加载，前端构建不读取项目 .env。
  envDir: false,
  server: {
    watch: { ignored: ['**/.certs/**'] },
    fs: { deny: ['.env', '.env.*', '*.{crt,pem,key}', '**/.certs/**', '**/.git/**'] },
  },
})
