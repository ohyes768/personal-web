/**
 * 池外自选股前端工具：批量粘贴代码解析 + 主板判定
 * 主板口径与后端 helpers.is_main_board 对齐（600/601/603/605/000/001/002/003）
 */

const MAIN_BOARD_PREFIXES = new Set(['600', '601', '603', '605', '000', '001', '002', '003']);

export function isMainBoardCode(code: string): boolean {
  return MAIN_BOARD_PREFIXES.has(code.slice(0, 3));
}

export function boardUnsupportedReason(code: string): string {
  const prefix = code.slice(0, 3);
  if (prefix === '300' || prefix === '301') return '创业板暂不支持，仅支持沪深主板 A 股';
  if (prefix === '688') return '科创板暂不支持，仅支持沪深主板 A 股';
  return '仅支持沪深主板 A 股';
}

/** 从自由文本提取候选代码片段：6 位数字串或 1~6 位数字（补零判断） */
function extractTokens(text: string): string[] {
  return text
    .split(/[\s,，、;；\n\r\t]+/)
    .map(t => t.trim())
    .filter(Boolean);
}

export interface ParsedPastedCodes {
  /** 归一后的合法主板代码（去重、保序） */
  valid: string[];
  /** 非主板：代码形如 6 位数字但前缀不在主板白名单 */
  nonMainBoard: { code: string; reason: string }[];
  /** 无法解析的输入（非数字 / 超长） */
  invalid: string[];
  /** 同一次粘贴里的重复项（第二次及以后出现） */
  duplicates: string[];
  /** 已在自选名单的代码（由调用方传入现有名单做比对） */
  existing: string[];
}

/**
 * 解析批量粘贴文本。
 * @param rawText 用户粘贴的原始文本（支持逗号/空格/换行/顿号分隔）
 * @param existingCodes 当前自选股名单（用于标记 already-existing）
 */
export function parsePastedCodes(rawText: string, existingCodes: Set<string>): ParsedPastedCodes {
  const result: ParsedPastedCodes = {
    valid: [],
    nonMainBoard: [],
    invalid: [],
    duplicates: [],
    existing: [],
  };
  const seen = new Set<string>();

  for (const token of extractTokens(rawText)) {
    const pure = token.replace(/[^0-9]/g, '');
    if (!pure || pure !== token || pure.length > 6) {
      result.invalid.push(token);
      continue;
    }
    const code = pure.padStart(6, '0');
    if (seen.has(code)) {
      result.duplicates.push(code);
      continue;
    }
    seen.add(code);
    if (!isMainBoardCode(code)) {
      result.nonMainBoard.push({ code, reason: boardUnsupportedReason(code) });
      continue;
    }
    if (existingCodes.has(code)) {
      result.existing.push(code);
      continue;
    }
    result.valid.push(code);
  }
  return result;
}
