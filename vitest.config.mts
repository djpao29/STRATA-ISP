import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Las pruebas con base de datos real comparten la misma base: se ejecutan de un archivo en uno.
    fileParallelism: !process.env.TEST_DATABASE_URL,
  },
})
