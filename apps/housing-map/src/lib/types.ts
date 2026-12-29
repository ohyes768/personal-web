// 小区综合数据
export interface Community {
  community_id: string;
  community_name: string;
  district: string;       // 滨江 / 萧山
  subdistrict: string;   // 原始房产板块
  coverage_street?: string | null; // 按坐标确定的萧山行政街道
  address: string;
  latitude: number;       // 高德坐标
  longitude: number;
  price: PriceInfo;      // 价格快照
  pois: POI[];           // 周边设施
  score: ScoreResult;    // 综合评分
  property_type?: string; // 物业类型：住宅/写字楼/公寓/商贸/其他
  boundary?: number[][][]; // 小区边界轮廓 (GCJ-02): [环][点][lng,lat]
  boundary_source?: 'shp' | 'osm' | 'osm-building'; // 轮廓来源: shp=本地Shapefile, osm=OpenStreetMap快照, osm-building=OSM建筑聚类估算
  build_year?: number | null;   // 建成年代(透明售房网), null=无数据
  parking_ratio?: number | null;  // 车位比 = 车位数/总户数, null=数据不足
  property_fee?: number | null;   // 物业费 元/㎡/月, null=无数据
  far_ratio?: number | null;      // 容积率, null=无数据
  greening_rate?: number | null;  // 绿化率 %, null=无数据
  nearest_subway?: { name: string; distance: number } | null; // 最近地铁站(直线距离,米)
  market_state?: MarketState;   // 房源类型: 新房项目/二手房/未知。缺失或非法一律按 unknown 处理, 不得默认成二手房
  project?: ProjectInfo | null; // 新房项目身份证据, 与 community_id 相互独立(项目 ID 不等于小区 ID)
  position?: PositionInfo | null; // 位置来源与核验状态, 用于区分实心(已核验)与空心(待核验)
}

// 房源类型: 显式状态证据缺失时为 unknown, 前端不得用"零挂牌"之类的猜测替代
export type MarketState = 'new_house' | 'second_hand' | 'unknown';

// 新房项目身份: 只投影后端已核验的字段, 没有的项目资料一律 null, 不从文本猜测
export interface ProjectInfo {
  project_id: string;
  project_name: string | null;
  sale_status: string | null;   // 在售 / 尾盘 / 待售 / 售完
  identity_url: string | null;  // 身份来源页, 售完项目仍保留但不据此判为新房
  captured_at: string | null;
}

// 项目位置来源: 售楼处坐标不满足项目上图资格, 故此处只表达项目所在地
export interface PositionInfo {
  source: 'amap' | 'manual' | 'historical_amap' | null;
  verified: boolean;            // true=已核验位置(实心), false=待核验(空心)
  address: string | null;       // 实际项目所在地
}

// API 价格条目 payload (双价投影): 字段缺失一律视为 null, 读取侧在
// lib/price-freshness.ts 归一化, 不在消费方各自解析。
export interface PriceEntryPayload {
  price: number;
  month: string | null;      // 价格所属月份; 挂牌价没有成交月份概念, 恒为 null
  captured_at: string | null;
  source_url: string | null;
  stale: boolean;            // 超过 30 天未成功更新
}

export interface PriceCountsPayload {
  listing_count: number;
  deal_count: number;
  captured_at: string | null; // 套数自己的采集时间, 与价格采集时间独立
}

// 每小区价格刷新状态 (price_refresh_status.json 同形): snake_case 枚举,
// 归一化时要求 outcome 为字符串才算有效, 其余字段缺失不崩。
export interface PriceRefreshStatusPayload {
  outcome: string;
  [key: string]: unknown;
}

export interface PriceInfo {
  listing_avg_price: number | null;     // 挂牌均价 (visible_listing_unit_price_avg)
  deal_avg_price: number | null;        // 签约均价 (monthly_deal_avg_latest)
  listing_count: number | null;         // 在售套数 (兼容旧快照; 新数据在 counts 槽)
  deal_count: number | null;            // 近30日签约
  snapshot_date: string;
  // 双价投影 (11-04-housing-price-freshness): 缺失一律 null; 新房隔离时全为 null
  deal?: PriceEntryPayload | null;
  listing?: PriceEntryPayload | null;
  history_deal?: PriceEntryPayload | null; // 过期签约, 仅历史参考
  counts?: PriceCountsPayload | null;
  refresh?: PriceRefreshStatusPayload | null;
}

// 展示/评分用价格: 优先签约均价, 无则用挂牌均价 (每个小区只有其中一种)
export function getDisplayPrice(price: PriceInfo): number | null {
  return price.deal_avg_price ?? price.listing_avg_price;
}

// 价格区间 -> 颜色 (浅色主题色阶, 地图轮廓/图例/表格共用; 无价灰色)
// 五档为色相递进(绿→黄绿→黄→橙→红), 每档色相差拉满, 避免"深绿/浅绿"式同色系深浅歧义
export function getPriceColor(price: number | null): string {
  if (!price) return '#9AA3AD';
  if (price < 20000) return '#3D9147';
  if (price < 35000) return '#A8C03C';
  if (price < 50000) return '#E5B32C';
  if (price < 70000) return '#E2711D';
  return '#D64545';
}

export interface POI {
  name: string;
  type: POIType;
  distance: number;       // 距小区距离(米)
  latitude: number;
  longitude: number;
}

export type POIType = 'subway' | 'school' | 'hospital' | 'mall' | 'park' | 'bus';

// 地图上展示的 POI 点（跨小区去重后）
export interface MapPOI {
  name: string;
  type: POIType;
  latitude: number;
  longitude: number;
  level?: SchoolLevel;   // 学校类专有: 学段
}

// 学校学段(按名称推断)
export type SchoolLevel = 'kindergarten' | 'primary' | 'middle' | 'university';

export const SCHOOL_LEVEL_LABELS: Record<SchoolLevel, string> = {
  kindergarten: '幼儿园',
  primary: '小学',
  middle: '中学',
  university: '大学',
};

// 紫色系深浅区分学段
export const SCHOOL_LEVEL_COLORS: Record<SchoolLevel, string> = {
  kindergarten: '#C9A7FF',
  primary: '#9B87F5',
  middle: '#7B68EE',
  university: '#5A4BD1',
};

/**
 * 从学校名称推断学段。
 * 返回 null 表示培训机构/文化设施等非学历教育噪音, 不在地图绘制。
 * 九年一贯制/职业学校/专修学校归入中学段。
 */
export function getSchoolLevel(name: string): SchoolLevel | null {
  if (/幼儿园|幼托|托育|学前教育|分园|幼幼|托崽/.test(name)) return 'kindergarten';
  if (/小学/.test(name)) return 'primary';
  if (/大学|学院|研究院|校区|院校/.test(name)) return 'university';
  if (/中学|初中|高中|初级|高级|实验|九年|一贯|职业|专修|中专|技校|学校|school/i.test(name)) return 'middle';
  return null;
}

export interface ScoreResult {
  total_score: number;      // 0-100 综合评分 (缺失维度按剩余权重归一化)
  location_score: number | null;  // 区位价值 (轨交可达性)
  product_score: number | null;   // 产品力 (楼龄)
  amenity_score: number | null;   // 配套 (教育/医疗/商业/公园; 地铁归区位)
  market_score: number | null;    // 市场面 (成交活跃度)
}

// 评分权重配置 (价格不参与评分: 价格是筛选条件而非居住质量, 且已隐含在市场定价中)
// 四维对齐专业评估框架: 区位价值/配套/产品力/市场面, 彼此正交
export interface ScoreWeights {
  location: number; // 区位价值, 默认 30
  amenity: number;  // 配套, 默认 30
  product: number;  // 产品力, 默认 25
  market: number;   // 市场面, 默认 15
}

// POI 分类配置
export interface POIConfig {
  radius: number;     // 搜索半径（米）
  weight: number;      // 权重占比
}

export const POI_CONFIGS: Record<POIType, POIConfig> = {
  subway: { radius: 800, weight: 0.25 },
  school: { radius: 1500, weight: 0.30 },
  hospital: { radius: 2000, weight: 0.15 },
  mall: { radius: 1500, weight: 0.15 },
  park: { radius: 1500, weight: 0.10 },
  bus: { radius: 500, weight: 0.05 },
};

// 预设小区数据（来自 data/binjiang_communities.json + price_snapshots.jsonl）
export const MOCK_COMMUNITIES: Community[] = [
  {
    community_id: '20044031',
    community_name: '万科璞悦湾',
    district: '滨江',
    subdistrict: '浦沿',
    address: '滨文路与浦沿路交叉口',
    latitude: 30.1749,
    longitude: 120.1785,
    price: {
      listing_avg_price: 40659,
      deal_avg_price: 38500,
      listing_count: 23,
      deal_count: 5,
      snapshot_date: '2026-05-08',
    },
    pois: [
      { name: '浦沿站', type: 'subway', distance: 350, latitude: 30.1755, longitude: 120.1790 },
      { name: '江南实验小学', type: 'school', distance: 800, latitude: 30.1730, longitude: 120.1770 },
      { name: '龙湖天街', type: 'mall', distance: 1200, latitude: 30.1700, longitude: 120.1800 },
    ],
    score: { total_score: 78, location_score: null, amenity_score: 82, product_score: null, market_score: null },
  },
  {
    community_id: '10001734',
    community_name: '世茂之西湖',
    district: '滨江',
    subdistrict: '浦沿',
    address: '浦沿街道世茂之西湖小区',
    latitude: 30.1812,
    longitude: 120.1856,
    price: {
      listing_avg_price: 47880,
      deal_avg_price: 45200,
      listing_count: 18,
      deal_count: 3,
      snapshot_date: '2026-05-08',
    },
    pois: [
      { name: '中医药大学站', type: 'subway', distance: 500, latitude: 30.1820, longitude: 120.1860 },
      { name: '滨江实验中学', type: 'school', distance: 1000, latitude: 30.1790, longitude: 120.1840 },
      { name: '星光大道', type: 'mall', distance: 800, latitude: 30.1800, longitude: 120.1830 },
    ],
    score: { total_score: 82, location_score: null, amenity_score: 85, product_score: null, market_score: null },
  },
  {
    community_id: '10001735',
    community_name: '世茂之西湖茂御居',
    district: '滨江',
    subdistrict: '浦沿',
    address: '浦沿街道茂御居',
    latitude: 30.1820,
    longitude: 120.1862,
    price: {
      listing_avg_price: 13290,
      deal_avg_price: 12800,
      listing_count: 45,
      deal_count: 12,
      snapshot_date: '2026-05-08',
    },
    pois: [
      { name: '中医药大学站', type: 'subway', distance: 450, latitude: 30.1825, longitude: 120.1865 },
      { name: '浦沿中心幼儿园', type: 'school', distance: 600, latitude: 30.1830, longitude: 120.1850 },
      { name: '江南时代', type: 'mall', distance: 900, latitude: 30.1810, longitude: 120.1870 },
    ],
    score: { total_score: 65, location_score: null, amenity_score: 70, product_score: null, market_score: null },
  },
];

// 统计数据
export interface DashboardStats {
  total_communities: number;
  avg_price: number;
  max_price: number;
  min_price: number;
}

export interface MarketReferenceRow {
  name: string;
  avg_price: number;
  mom_percent: number;
  map_subdistrict: string;
  map_scope_note: string;
}

export interface MarketReferenceAvailable {
  available: true;
  source: { name: string; url: string; captured_at: string };
  scope: string;
  price_kind: 'listing_reference';
  overall: { avg_price: number; mom_percent: number; yoy_percent: number };
  subdistricts: MarketReferenceRow[];
}

export interface MarketReferenceUnavailable {
  available: false;
  reason: string;
}

export type MarketReference = MarketReferenceAvailable | MarketReferenceUnavailable;

export function isListingReference(value: unknown): value is MarketReferenceAvailable {
  if (!value || typeof value !== 'object') return false;
  const reference = value as Partial<MarketReferenceAvailable>;
  return reference.available === true && reference.price_kind === 'listing_reference'
    && Boolean(reference.source?.name && reference.source.url && reference.source.captured_at)
    && Boolean(reference.overall) && Array.isArray(reference.subdistricts);
}

// 地图收录口径统计 (/api/communities 的 stats 字段, 无 registry 时为 null)
export interface MapAdmissionStats {
  admitted: number;               // 目录收录总量
  displayed: number;              // 通过上图门槛的新房项目点，或有可展示边界的其他小区（不含问号占位）
  hidden: Record<string, number>; // 未展示原因，含边界待补
}

const HIDDEN_STATUS_LABELS: Record<string, string> = {
  missing_boundary: '边界待补',
  missing_coordinates: '缺坐标',
  check_coordinates: '坐标待核',
  outside_scope: '围栏外',
  check_name: '名称待核',
  merged_duplicate: '重复合并',
};

export function formatAdmissionStats(stats: MapAdmissionStats): { line: string; title: string } {
  const hiddenCount = Object.values(stats.hidden).reduce((sum, n) => sum + n, 0);
  const title = Object.entries(stats.hidden)
    .filter(([, n]) => n > 0)
    .map(([status, n]) => `${HIDDEN_STATUS_LABELS[status] ?? status} ${n}`)
    .join(' · ');
  return {
    line: `收录 ${stats.admitted} · 展示 ${stats.displayed} · 未展示 ${hiddenCount}`,
    title,
  };
}
