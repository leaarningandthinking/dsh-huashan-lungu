/**
 * 标的代码口径：A 股 6 位，港股 5 位。
 *
 * 为什么单独成文件：解析输入、数据源、数据卡、工具校验都要判「这是不是港股」，
 * 散落在各处各写一遍正则，早晚出现一处认、一处不认。
 *
 * A 股：沪 6/9、深 0/3、北 4/8；
 * 港股：5 位数字（00700 / 09988），东财 secid 市场号固定 116。
 */
const A_SHARE_RE = /^\d{6}$/
const HK_RE = /^\d{5}$/

export function isHkCode(code: string): boolean {
  return HK_RE.test(code)
}

/** 沪 6/9、深 0/3、北 4/8；港股返回 null（港股不靠首位判市场）。 */
export function exchangeOf(code: string): 'sh' | 'sz' | 'bj' | null {
  if (!A_SHARE_RE.test(code)) return null
  const head = code[0]
  if (head === '6' || head === '9') return 'sh'
  if (head === '0' || head === '3') return 'sz'
  if (head === '4' || head === '8') return 'bj'
  return null
}

export function isValidCode(code: string): boolean {
  return isHkCode(code) || exchangeOf(code) !== null
}
