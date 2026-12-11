// 域不变量属性测试：用固定种子 + 固定运行次数锁定纯函数的数学与业务不变量。
//
// 种子默认 20261210，可用 PROPERTY_SEED 覆盖以复现其他输入序列；非法值在
// 模块加载期立即抛错，绝不静默回落到默认种子。全程不读取 Date.now() 或
// Math.random()，同一份代码与同一颗种子必须给出同样的输入序列与结论。
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { errorMessage } from './backendClient'
import { channelLabel, formatSize, modeLabel, phaseLabel } from './format'
import {
  normalizeSearchLayout,
  normalizeSearchLimit,
  nextSearchLayout,
  SEARCH_LIMIT_MAX,
  SEARCH_LIMIT_MIN,
  SEARCH_LIMIT_STEP,
} from './searchPreferences'
import {
  DEFAULT_SEARCH_LAYOUT,
  DEFAULT_SEARCH_LIMIT,
  SEARCH_LAYOUTS,
  type AppPhase,
  type EverythingChannel,
  type SearchLayout,
  type SetupMode,
} from './types'

const DEFAULT_SEED = 20261210
const NUM_RUNS = 100

function resolvePropertySeed(): number {
  const raw = process.env.PROPERTY_SEED
  if (raw === undefined) return DEFAULT_SEED
  const trimmed = raw.trim()
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`PROPERTY_SEED 必须是十进制整数：${JSON.stringify(raw)}`)
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value)) {
    throw new Error(`PROPERTY_SEED 超出安全整数范围：${JSON.stringify(raw)}`)
  }
  return value
}

const RUN_OPTIONS = { seed: resolvePropertySeed(), numRuns: NUM_RUNS } as const

// 覆盖字符串、整数、浮点、大整数以及 NaN / ±Infinity / 空值等全部输入形态。
const arbitraryScalar = fc.oneof(
  fc.anything(),
  fc.bigInt(),
  fc.constantFrom(
    undefined,
    null,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER,
    Number.MIN_SAFE_INTEGER,
  ),
)

function asSizeInput(value: unknown): string {
  return typeof value === 'string' ? value : String(value)
}

const SIZE_UNIT_SCALE: Record<string, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 * 1024,
  GB: 1024 * 1024 * 1024,
}

function parseFormattedSize(text: string): number {
  const match = /^(\d+(?:\.\d+)?) (B|KB|MB|GB)$/.exec(text)
  if (!match) throw new Error(`formatSize 输出无法解析：${JSON.stringify(text)}`)
  return Number(match[1]) * SIZE_UNIT_SCALE[match[2]]
}

describe('属性·格式化函数全域稳定性', () => {
  it('标签函数与 formatSize 对任意输入都不抛异常且返回非空字符串', async () => {
    await fc.assert(
      fc.property(arbitraryScalar, (value) => {
        const labels = [
          modeLabel(value as SetupMode | undefined),
          channelLabel(value as EverythingChannel | undefined),
          phaseLabel(value as AppPhase),
        ]
        for (const label of labels) {
          expect(typeof label).toBe('string')
          expect(label.length).toBeGreaterThan(0)
        }
        const sizeText = formatSize(asSizeInput(value))
        expect(typeof sizeText).toBe('string')
        expect(sizeText.length).toBeGreaterThan(0)
      }),
      RUN_OPTIONS,
    )
  })

  it('formatSize 对非正数与非有限值原样回显，无内容时回落到占位符', async () => {
    await fc.assert(
      fc.property(fc.string(), (raw) => {
        const value = Number(raw)
        if (!Number.isFinite(value) || value <= 0) {
          expect(formatSize(raw)).toBe(raw || '-')
        }
      }),
      RUN_OPTIONS,
    )
  })

  it('formatSize 的单位档位与取值域一致，且换算结果随字节数单调不减', async () => {
    const bytes = fc.integer({ min: 1, max: 1024 ** 4 })
    await fc.assert(
      fc.property(bytes, bytes, (left, right) => {
        const lower = Math.min(left, right)
        const upper = Math.max(left, right)
        const lowerText = formatSize(String(lower))
        const upperText = formatSize(String(upper))
        expect(parseFormattedSize(lowerText)).toBeLessThanOrEqual(parseFormattedSize(upperText))

        const expectedUnit =
          upper < 1024 ? ' B' : upper < 1024 ** 2 ? ' KB' : upper < 1024 ** 3 ? ' MB' : ' GB'
        expect(upperText.endsWith(expectedUnit)).toBe(true)
      }),
      RUN_OPTIONS,
    )
  })

  it('标签映射对已知枚举值稳定，未知值回落到固定文案', () => {
    expect(modeLabel('global')).toBe('全局索引')
    expect(modeLabel()).toBe('未配置')
    expect(channelLabel('dev')).toBe('开发版')
    expect(channelLabel('release')).toBe('正式版')
    expect(channelLabel()).toBe('读取中')
    expect(phaseLabel('ready')).toBe('Ready')
    expect(phaseLabel('failed')).toBe('Needs attention')
    expect(phaseLabel('starting')).toBe('Starting')
  })
})

describe('属性·搜索数量归一化不变量', () => {
  it('任意数值都被收敛到 [20, 500] 且按步长 20 对齐，归一化幂等', async () => {
    await fc.assert(
      fc.property(arbitraryScalar, (value) => {
        const input = typeof value === 'number' ? value : Number(value)
        const normalized = normalizeSearchLimit(input)
        expect(Number.isInteger(normalized)).toBe(true)
        expect(normalized).toBeGreaterThanOrEqual(SEARCH_LIMIT_MIN)
        expect(normalized).toBeLessThanOrEqual(SEARCH_LIMIT_MAX)
        expect((normalized - SEARCH_LIMIT_MIN) % SEARCH_LIMIT_STEP).toBe(0)
        expect(normalizeSearchLimit(normalized)).toBe(normalized)
        if (!Number.isFinite(input)) {
          expect(normalized).toBe(DEFAULT_SEARCH_LIMIT)
        }
      }),
      RUN_OPTIONS,
    )
  })

  it('区间内归一化结果始终是距输入最近的合法步长点', async () => {
    const finite = fc.double({
      min: SEARCH_LIMIT_MIN,
      max: SEARCH_LIMIT_MAX,
      noNaN: true,
      noDefaultInfinity: true,
    })
    await fc.assert(
      fc.property(finite, (value) => {
        const normalized = normalizeSearchLimit(value)
        expect(Math.abs(normalized - value)).toBeLessThanOrEqual(SEARCH_LIMIT_STEP / 2)
      }),
      RUN_OPTIONS,
    )
  })
})

describe('属性·搜索布局归一化与循环不变量', () => {
  it('任意输入都闭合到 SEARCH_LAYOUTS，归一化幂等', async () => {
    const layoutInput = fc.oneof(
      fc.constantFrom(...SEARCH_LAYOUTS),
      fc.string(),
      fc.constant(null),
    )
    await fc.assert(
      fc.property(layoutInput, (value) => {
        const normalized = normalizeSearchLayout(value)
        expect(SEARCH_LAYOUTS).toContain(normalized)
        expect(normalizeSearchLayout(normalized)).toBe(normalized)
        if (value !== null && (SEARCH_LAYOUTS as readonly string[]).includes(value)) {
          expect(normalized).toBe(value)
        } else {
          expect(normalized).toBe(DEFAULT_SEARCH_LAYOUT)
        }
      }),
      RUN_OPTIONS,
    )
  })

  it('nextSearchLayout 以 SEARCH_LAYOUTS 长度为周期回到原点且不重复', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...SEARCH_LAYOUTS), (start) => {
        let current: SearchLayout = start
        const visited: SearchLayout[] = [current]
        for (let index = 0; index < SEARCH_LAYOUTS.length; index += 1) {
          const next = nextSearchLayout(current)
          expect(SEARCH_LAYOUTS).toContain(next)
          expect(next).not.toBe(current)
          current = next
          visited.push(current)
        }
        expect(current).toBe(start)
        expect(new Set(visited).size).toBe(SEARCH_LAYOUTS.length)
      }),
      RUN_OPTIONS,
    )
  })
})

describe('属性·错误文案归一化不变量', () => {
  it('任意异常对象或原始值都不抛错，且带非空回落文案时输出非空', async () => {
    await fc.assert(
      fc.property(fc.anything(), fc.string({ minLength: 1 }), (error, fallback) => {
        const run = () => errorMessage(error, fallback)
        expect(run).not.toThrow()
        const text = run()
        expect(typeof text).toBe('string')
        expect(text.length).toBeGreaterThan(0)
      }),
      RUN_OPTIONS,
    )
  })

  it('优先取 message，再取原始值，最后使用回落文案', () => {
    expect(errorMessage(new Error('真实错误'), '默认文案')).toBe('真实错误')
    expect(errorMessage({ message: '对象错误' }, '默认文案')).toBe('对象错误')
    expect(errorMessage('原始错误', '默认文案')).toBe('原始错误')
    expect(errorMessage(null, '默认文案')).toBe('默认文案')
    expect(errorMessage('', '默认文案')).toBe('默认文案')
    expect(errorMessage(undefined, '默认文案')).toBe('默认文案')
    expect(errorMessage([], '默认文案')).toBe('默认文案')
  })
})
