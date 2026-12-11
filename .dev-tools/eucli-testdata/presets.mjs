import { registerPreset } from './engine/registry.mjs'

// 自由叠层封装：预设只声明「主题组合 + 主题缺省值」，
// 不携带任何生成逻辑，具体产物完全由被引用的主题原子负责。
// fresh-empty 已在 engine/registry.mjs 预注册，这里只登记另外两套。

registerPreset({
  name: 'access-ready',
  description: '外部访问密钥就绪态：base 之上一把把确定性占位密钥',
  topics: ['access-keys'],
})

registerPreset({
  name: 'stress-keys',
  description: '大规模外部访问密钥列表压力态：密钥就绪态叠加线性放缩的批量密钥',
  topics: ['access-keys', 'bulk-keys'],
})
