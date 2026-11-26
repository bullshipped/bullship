import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { thirdPartyLicenses } from '../../third-party-licenses.ts'

export default defineConfig({
  plugins: [react(), thirdPartyLicenses()],
  server: { port: 5173, proxy: { '/api': 'http://localhost:3200' } },
})
