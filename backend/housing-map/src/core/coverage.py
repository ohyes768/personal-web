"""Transparent Housing (TMSF) candidate scope. Only coordinates confirm a street."""

import re

from src.core.boundary import XIAOSHAN_BORDER_BOUNDARIES

# Streets and towns outside coverage that platform addresses can still name.
XIAOSHAN_OTHER_STREETS = (
    '宁围', '蜀山', '新街', '新塘', '义桥', '临浦', '瓜沥', '南阳', '靖江',
    '党湾', '所前', '戴村', '河上', '楼塔', '浦阳', '进化', '衙前', '益农',
)

# “北干街道”/“瓜沥镇” in an address; each match is the bare street name.
XIAOSHAN_STREET_PATTERN = re.compile(
    '(' + '|'.join((*XIAOSHAN_BORDER_BOUNDARIES, *XIAOSHAN_OTHER_STREETS)) + ')(?:街道|镇)')

# 盈丰街道原属宁围街道拆分，旧地址常仍写「宁围街道」；仅当 GCJ-02 坐标已实证落在盈丰内时兼容。
XIAOSHAN_STREET_ALIASES = {'盈丰': frozenset({'宁围'})}


def street_address_matches(address, target_street, *, point_street=None):
    """Address street/town names must match target_street; 宁围 only aliases 盈丰 with a verified 盈丰 point."""
    allowed = {target_street}
    if point_street == target_street:
        allowed |= XIAOSHAN_STREET_ALIASES.get(target_street, frozenset())
    return all(s in allowed for s in XIAOSHAN_STREET_PATTERN.findall(address or ''))

# Source plates overlap administrative borders. In the October snapshot six
# 宁围 and two 开发区 addresses actually landed in 盈丰.
XIAOSHAN_PLATES = frozenset({'钱江世纪城', '盈丰', '北干', '城厢', '闻堰', '湘湖', '开发区', '宁围'})


# The project index supplies areaname, with different labels from ESF.
# Broader sales areas are discovery hints only, never proof of admission.
XIAOSHAN_PROJECT_PLATES = XIAOSHAN_PLATES | {'萧山市北', '萧山老城区', '萧山新区', '萧山湘湖'}


def in_tmsf_scope(district, plate, *, kind='community'):
    area = (district or '').strip().removesuffix('区')
    if area == '滨江':
        return kind in {'community', 'project'}
    if area != '萧山' or kind not in {'community', 'project'}:
        return False
    allowed = XIAOSHAN_PROJECT_PLATES if kind == 'project' else XIAOSHAN_PLATES
    return isinstance(plate, str) and plate.strip().removesuffix('街道') in allowed
