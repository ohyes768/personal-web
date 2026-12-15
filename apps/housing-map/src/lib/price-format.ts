// 价格展示格式（12-14 / 10-12 统一口径）。
//
// 只做显示层的换算与单位标注，不改变任何计算精度：
// - 卡片单价 → 万元/㎡ 两位小数（31882 → "3.19万"）
// - 详情单价 → 整数元/㎡ 带千位分隔（31882 → "31,882"）
// - 总价 → 两位小数万元（4760000 → "476.00万"）
//
// 未知一律返回 null，由调用方渲染 "—"，绝不显示 0 冒充数据。

const integer = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// 卡片单价：万元/㎡ 两位小数。返回纯数字文本，单位由调用方补，方便复用。
export function wanPerSquareMetre(value: unknown): string | null {
  const price = finite(value);
  if (price == null || price <= 0) return null;
  return (price / 10000).toFixed(2);
}

// 详情单价：整数元/㎡ 带千位分隔。
export function yuanPerSquareMetre(value: unknown): string | null {
  const price = finite(value);
  if (price == null || price <= 0) return null;
  return integer.format(Math.round(price));
}

// 总价：两位小数万元。
export function wanTotal(value: unknown): string | null {
  const total = finite(value);
  if (total == null || total <= 0) return null;
  return (total / 10000).toFixed(2);
}
