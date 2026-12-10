import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve('src/shared'),
      '@main': resolve('src/main')
    }
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: [
        'src/shared/**/*.ts',
        'src/main/utils/logger.ts',
        'src/main/utils/async.ts',
        'src/main/utils/limiter.ts',
        'src/main/storage/path.ts',
        'src/main/storage/errors.ts',
        'src/main/settings/store.ts',
        'src/main/cache/dir-cache.ts',
        'src/main/db/records/progress.ts',
        'src/main/archive/range-zip-reader.ts'
      ],
      thresholds: {
        lines: 70,
        functions: 70,
        branches: 60,
        statements: 70
      }
    }
  }
})
