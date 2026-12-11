import { DEFAULT_SEARCH_LAYOUT, DEFAULT_SEARCH_LIMIT, SEARCH_LAYOUTS, type SearchLayout } from './types'

// 搜索偏好的纯归一化层：不依赖 DOM、Tauri 或任何副作用，
// 既供 App.tsx 读写本地存储，也供属性测试直接验证不变量。
export const SEARCH_LIMIT_MIN = 20
export const SEARCH_LIMIT_MAX = 500
export const SEARCH_LIMIT_STEP = 20

/** 把任意数值收敛到 [20, 500] 且按步长 20 对齐的合法搜索数量。 */
export function normalizeSearchLimit(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SEARCH_LIMIT
  const snapped = SEARCH_LIMIT_MIN + Math.round((value - SEARCH_LIMIT_MIN) / SEARCH_LIMIT_STEP) * SEARCH_LIMIT_STEP
  return Math.min(SEARCH_LIMIT_MAX, Math.max(SEARCH_LIMIT_MIN, snapped))
}

/** 把任意存储值收敛到已知搜索布局，未知值回落到默认布局。 */
export function normalizeSearchLayout(value: string | null): SearchLayout {
  return SEARCH_LAYOUTS.includes(value as SearchLayout) ? (value as SearchLayout) : DEFAULT_SEARCH_LAYOUT
}

/** 按 SEARCH_LAYOUTS 声明顺序取下一个布局，末尾循环回起点。 */
export function nextSearchLayout(current: SearchLayout): SearchLayout {
  const index = SEARCH_LAYOUTS.indexOf(current)
  return SEARCH_LAYOUTS[(index + 1) % SEARCH_LAYOUTS.length]
}
