import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.{ts,tsx}'],
    // 性能基准（*.perf.test.ts）与属性测试（*.property.test.ts）都是独立原子，
    // 默认不参与常规回归；分别由各自的专用配置驱动。
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.perf.test.ts', '**/*.property.test.ts'],
  },
})
