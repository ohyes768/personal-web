"""导出"汉字 -> 拼音"单字表, 让 name_similarity.pinyin_key 运行时不再依赖 pypinyin。

pypinyin 启动即加载整本单字表 + 4.7 万条词组表, 常驻约 50 MB; 小区名匹配只用它做
同音字兜底, 一张"字 -> 默认读音"的表就够。本脚本离线跑一次, 产出
src/services/pinyin_table.json (基本汉字区 U+4E00..U+9FFF 内 pypinyin 认识的字, 取
第一读音, 无声调, ü 记作 v, 与 lazy_pinyin 默认风格一致)。

用法 (pypinyin 已移到 dev 依赖, 先 uv sync --extra dev):
    python scripts/build_pinyin_table.py
"""
import json
import sys
from pathlib import Path

from pypinyin import lazy_pinyin

TABLE_PATH = Path(__file__).resolve().parents[1] / 'src' / 'services' / 'pinyin_table.json'

# 单字表只能存一个读音。pypinyin 靠词组表消歧 ("长河" 读 chang), 我们没有词组表,
# 所以把地名里压倒性读法的多音字钉死到那个读音; 取值依据是对 data/ 下 909 个小区名
# 的核对: 其余多音字 (乐/行/朝/弄 ...) 在小区名里不出现, 维持 pypinyin 默认。
DEFAULT_OVERRIDES = {
    '长': 'chang',  # 长河/长江中路/长兴苑 ... 12 处, 无一读 zhang
    '都': 'du',  # 都市阳光/丽港都市公寓 ... 4 处, 无一读 dou
}


def build_table() -> dict[str, str]:
    table = {}
    for code in range(0x4E00, 0xA000):
        char = chr(code)
        reading = DEFAULT_OVERRIDES.get(char) or lazy_pinyin(char)[0]
        if reading != char:  # pypinyin 不认识的字原样返回, 不进表
            table[char] = reading
    return table


def main() -> int:
    table = build_table()
    TABLE_PATH.write_text(
        json.dumps(table, ensure_ascii=False, separators=(',', ':'), sort_keys=True),
        encoding='utf-8',
    )
    print(f'{len(table)} chars -> {TABLE_PATH} ({TABLE_PATH.stat().st_size / 1024:.0f} KB)')
    return 0


if __name__ == '__main__':
    sys.exit(main())
