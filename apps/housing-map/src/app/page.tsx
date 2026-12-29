'use client';

import { useState, useCallback, useEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react';
import type { Community, MapPOI, SchoolLevel, MapAdmissionStats } from '@/lib/types';
import { getDisplayPrice, getSchoolLevel, formatAdmissionStats, SCHOOL_LEVEL_LABELS, SCHOOL_LEVEL_COLORS } from '@/lib/types';
import { isInScope } from '@/lib/binjiang-boundary';
import { AREA_OPTIONS, areaBounds, areaLabel, DISTRICTS, matchesArea, type DistrictFilter } from '@/lib/coverage';
import {
  isNewHouse,
  isSecondHand,
  marketStateOf,
  visibleCommunities,
  type MarketMode,
  type PriceMode,
} from '@/lib/market-map';
import BinjiangMap from '@/components/map/BinjiangMap';
import { NEW_HOUSE_COLOR } from '@/components/map/NewHouseLayer';
import MarketModeFilter from '@/components/community/MarketModeFilter';
import NewHouseDetail from '@/components/community/NewHouseDetail';
import CommunityDetailTabs, { type DetailTab } from '@/components/community/CommunityDetailTabs';
import { BoundaryWorkflowPreview, BoundaryWorkflowSection, type BoundaryPanelView, type BoundaryWorkflowActions } from '@/components/community/BoundaryWorkflowPanel';
import { useBoundaryWorkflow } from '@/lib/use-boundary-workflow';
import type { BoundaryPreview } from '@/components/map/BinjiangMap';
import LatestAuctionCard from '@/components/community/LatestAuctionCard';
import CommunityRentalMetrics from '@/components/community/CommunityRentalMetrics';
import AuctionDataList from '@/components/auction/AuctionDataList';
import CommunityManagement from '@/components/community/CommunityManagement';
import AppTabs, { type AppTab } from '@/components/AppTabs';
import SecondHandOverview from '@/components/community/SecondHandOverview';
import PriceDetails from '@/components/community/PriceDetails';
import PriceRefreshControls from '@/components/community/PriceRefreshControls';
import {
  dualPriceLines,
  normalizePriceBlock,
  normalizeRefreshCounts,
  normalizeRefreshJob,
  refreshJobFromStartPayload,
  refreshStatusLine,
  type RefreshJobView,
} from '@/lib/price-freshness';
import { fetchAuctionData, type AuctionSummary } from '@/lib/auction-types';
import PriceDetailPage from '@/components/community/PriceDetailPage';
import { parseSource, type PriceSource } from '@/lib/price-detail-types';
import { compareNumericMissingLast } from '@/lib/rental-dashboard';
import {
  DASH_MARKET_FILTER_OPTIONS,
  dashboardStats,
  filterDashboardCommunities,
  type DashMarketFilter,
  type DashPriceRange,
  type DashScoreRange,
} from '@/lib/dashboard-filter';

// N4: 会话内工作现场（当前页签 + 搜索词）的 sessionStorage 键
const HMAP_SESSION_KEY = 'housing-map-session';

// 从 API 获取小区数据 (连带收录口径统计, 避免二次拉取完整列表)
// ok=false 表示这次刷新失败: 调用方要区分"保存失败"与"保存成功但刷新失败", 不能把列表清空
async function fetchCommunities(): Promise<{ communities: Community[]; stats: MapAdmissionStats | null; ok: boolean }> {
  try {
    const res = await fetch('/api/map/communities');
    const payload = await res.json();
    return { communities: payload.data || [], stats: payload.stats ?? null, ok: true };
  } catch (error) {
    console.error('Failed to fetch communities:', error);
    return { communities: [], stats: null, ok: false };
  }
}

// POI 图层配置 (浅色底图配色, 与 BinjiangMap 的 POI_MARKER_COLORS 保持一致)
const POI_CONFIG = {
  subway: { color: '#3B76D2', label: '地铁', icon: '🚇' },
  school: { color: '#6C5CE7', label: '学校', icon: '🏫' },
  hospital: { color: '#D94F7E', label: '医院', icon: '🏥' },
  mall: { color: '#DE8F0E', label: '商场', icon: '🛍️' },
  park: { color: '#2E9E55', label: '公园', icon: '🌳' },
  bus: { color: '#4899BE', label: '公交', icon: '🚌' },
} as const;

type POIType = keyof typeof POI_CONFIG;

// 价格区间 -> 颜色: 见 types.ts getPriceColor (浅色主题共用)

// 弹窗周边配套展示的五类 (公交数据量可忽略, 不列)
const POI_TILE_TYPES: POIType[] = ['subway', 'school', 'hospital', 'mall', 'park'];

// 按 POI 类型分组并按距离排序: 磁贴与评分明细共用同一份数据
function sortPoisByType(community: Community): Partial<Record<POIType, Community['pois']>> {
  const groups = community.pois.reduce((acc, poi) => {
    const type = poi.type as POIType;
    if (!acc[type]) acc[type] = [];
    acc[type].push(poi);
    return acc;
  }, {} as Record<POIType, Community['pois']>);

  const sorted: Partial<Record<POIType, Community['pois']>> = {};
  for (const type of Object.keys(groups) as POIType[]) {
    sorted[type] = [...groups[type]].sort((a, b) => a.distance - b.distance);
  }
  return sorted;
}

// 周边配套磁贴: 二手房与新房详情共用同一套渲染, 避免两处各写一套
function CommunityPoiTiles({ community }: { community: Community }) {
  const [expandedPOI, setExpandedPOI] = useState<POIType | null>(null);
  const poiSorted = sortPoisByType(community);

  return (
    <>
      <div className="panel-title">周边配套（1500m内）</div>
      {community.pois.length > 0 ? (
        <>
          <div className="poi-tiles">
            {POI_TILE_TYPES.map(type => {
              const pois = poiSorted[type] || [];
              const config = POI_CONFIG[type as POIType];
              const empty = pois.length === 0;
              const active = expandedPOI === type;
              return (
                <button
                  key={type}
                  className={`poi-tile${active ? ' active' : ''}${empty ? ' empty' : ''}`}
                  style={{ '--tile-color': config.color } as CSSProperties}
                  onClick={() => !empty && setExpandedPOI(active ? null : type)}
                  disabled={empty}
                >
                  <span className="poi-tile-icon">{config.icon}</span>
                  <span className="poi-tile-count">{pois.length}</span>
                  <span className="poi-tile-near">{empty ? '—' : `近${pois[0].distance}m`}</span>
                </button>
              );
            })}
          </div>
          {expandedPOI && (poiSorted[expandedPOI] || []).length > 0 && (
            <div className="poi-tile-list">
              {(poiSorted[expandedPOI] || []).map((poi, idx) => (
                <div key={`${expandedPOI}-${idx}`} className="poi-item">
                  <div className="poi-icon" style={{ backgroundColor: `${POI_CONFIG[expandedPOI as POIType].color}20` }}>
                    {POI_CONFIG[expandedPOI as POIType].icon}
                  </div>
                  <div className="poi-info">
                    <div className="poi-name">{poi.name}</div>
                    <div className="poi-meta">{POI_CONFIG[expandedPOI as POIType].label}</div>
                  </div>
                  <div className="poi-distance">{poi.distance}m</div>
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <div style={{ color: 'var(--text-muted)', fontSize: '13px', padding: '12px 0' }}>
          暂无周边设施数据
        </div>
      )}
    </>
  );
}

// F1: 抽屉打开时 Esc 关闭. 组件只在打开时挂载, 所以 active 恒为 true
function useEscClose(onClose: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
}

// F16: 小区弹窗内「翻开的评分卡 / 详情 tab」按 communityId 缓存, 换回同一小区时现场还在
// (原先父组件以 community_id 作 key 重挂载本组件, 换小区即丢状态)
const popupUiCache = new Map<string, { tab: DetailTab; flipped: ScoreCardKey[] }>();

// 小区弹窗组件: 只用于二手房, 新房走 NewHouseDetail (项目证据一套 UI)
function CommunityPopup({
  community,
  onClose,
  auctionCount,
  auctionRefreshVersion,
  boundaryContent,
  onOpenPriceDetail,
}: {
  community: Community;
  onClose: () => void;
  auctionCount?: number;
  auctionRefreshVersion: number;
  boundaryContent?: ReactNode;
  onOpenPriceDetail: (communityId: string, source: 'auction' | 'signed', month?: string | null) => void;
}) {
  // 每张评分卡独立翻转 (互不影响), Set 记录当前翻开的维度
  // 切换小区时收起展开的分类与翻开的评分卡: 由父组件以 community_id 作为 key 重挂载本组件实现
  // F16: 翻开的维度与详情 tab 按小区缓存, 换回同一小区时现场还在
  const [flippedScores, setFlippedScores] = useState<Set<ScoreCardKey>>(
    () => new Set(popupUiCache.get(community.community_id)?.flipped ?? [])
  );
  const initialTab: DetailTab = popupUiCache.get(community.community_id)?.tab ?? 'overview';
  const poiSorted = sortPoisByType(community);

  const toggleScoreCard = useCallback((key: ScoreCardKey) => {
    setFlippedScores(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // F16: 翻转与 tab 变化落缓存, 重挂载时恢复
  useEffect(() => {
    const entry = popupUiCache.get(community.community_id) ?? { tab: 'overview' as DetailTab, flipped: [] as ScoreCardKey[] };
    entry.flipped = [...flippedScores];
    popupUiCache.set(community.community_id, entry);
  }, [flippedScores, community.community_id]);
  const handleTabChange = useCallback((tab: DetailTab) => {
    const entry = popupUiCache.get(community.community_id) ?? { tab: 'overview' as DetailTab, flipped: [] as ScoreCardKey[] };
    entry.tab = tab;
    popupUiCache.set(community.community_id, entry);
  }, [community.community_id]);

  useEscClose(onClose);

  return (
    <div className="community-popup community-popup-resale open animate-fade-in" role="dialog" aria-modal="false" aria-label={`小区详情：${community.community_name}`}>
      <div className="popup-header">
        <div>
          <span className="popup-title">{community.community_name}</span>
          <span className="popup-subdistrict">{areaLabel(community) || community.district}</span>
        </div>
        <div className="popup-score">
          <span className="score-badge">{community.score.total_score}</span>
          <span className="score-label">综合评分</span>
        </div>
        <button className="close-btn" onClick={onClose} aria-label="关闭小区详情">×</button>
      </div>

      <CommunityDetailTabs communityId={community.community_id} auctionCount={auctionCount} boundary={boundaryContent}
        initialTab={initialTab} onTabChange={handleTabChange}>
      <p className="auction-meta">普通房价快照：{community.price.snapshot_date || '未知'} · 均价单位：元/㎡</p>
        {/* 双价与时效 (R1/R2/R3): 签/挂各自展示价格、所属月份、采集日、陈旧提示,
            过期签约进历史参考, 无有效价显示"暂无近期价格"; 套数带独立采集时间 */}
        <div className="popup-price-row">
          <PriceDetails price={community.price} communityId={community.community_id}
            onOpenSigned={() => onOpenPriceDetail(community.community_id, 'signed', community.price?.deal?.month ?? null)} />
          <LatestAuctionCard communityId={community.community_id} refreshVersion={auctionRefreshVersion}
            onOpen={() => onOpenPriceDetail(community.community_id, 'auction')} />
          <CommunityRentalMetrics communityId={community.community_id} />
        </div>

        {/* 评分维度 2×2 大卡: 可点击翻转看明细, 宽度翻倍解决明细显示不下 */}
        <div className="score-grid">
          <ScoreCard
            label="区位" icon="📍"
            score={community.score.location_score}
            detail={<SubwayDetail subway={community.nearest_subway} />}
            flipped={flippedScores.has('location')}
            onFlip={() => toggleScoreCard('location')}
          />
          <ScoreCard
            label="配套" icon="🛒"
            score={community.score.amenity_score}
            detail={<AmenityDetail pois={poiSorted} />}
            flipped={flippedScores.has('amenity')}
            onFlip={() => toggleScoreCard('amenity')}
          />
          <ScoreCard
            label="产品" icon="🏢"
            score={community.score.product_score}
            detail={<ProductDetail c={community} />}
            flipped={flippedScores.has('product')}
            onFlip={() => toggleScoreCard('product')}
          />
          <ScoreCard
            label="市场" icon="💹"
            score={community.score.market_score}
            detail={<MarketDetail c={community} />}
            flipped={flippedScores.has('market')}
            onFlip={() => toggleScoreCard('market')}
          />
        </div>

        {/* F7: 综合评分是黑箱, 给一行可见的构成说明, 点开看权重与规则 */}
        <details className="score-composition">
          <summary aria-label="综合评分构成说明">评分怎么算？</summary>
          <p className="score-composition-text">
            综合评分 = 四个维度按权重加权：区位 30%（看最近地铁距离）、配套 30%（1.5km 内学校/医院/商场/公园/公交的数量与最近距离）、
            产品 25%（楼龄/容积率/车位比/物业费/绿化率，缺项自动剔除重归一）、市场 15%（近 30 日签约套数，超 30 天未核验剔除）；
            价格不参与评分，缺失维度不计入并从分母中扣除。
          </p>
        </details>

      <CommunityPoiTiles community={community} />
      </CommunityDetailTabs>
    </div>
  );
}

function AreaSelect({ district, value, onChange }: {
  district: DistrictFilter;
  value: string;
  onChange: (street: string) => void;
}) {
  return (
    <label className="directory-filter-field area-select">
      <span>{district === '萧山' ? '街道' : district === '滨江' ? '板块' : '街道 / 板块'}</span>
      <select className="select-input" value={value} onChange={e => onChange(e.target.value)}>
        <option value="">全部</option>
        {Object.entries(AREA_OPTIONS).map(([name, streets]) => (
          (district === 'all' || district === name) &&
          <optgroup key={name} label={name}>
            {streets.map(street => <option key={street} value={street}>{street}</option>)}
          </optgroup>
        ))}
      </select>
    </label>
  );
}

export default function BinjiangMapPage() {
  const [auctionCounts, setAuctionCounts] = useState<Record<string, number>>({});
  const loadAuctionCounts = useCallback(async () => {
    try {
      const data = await fetchAuctionData<AuctionSummary>('auctions/community-summary');
      setAuctionCounts(data.counts);
    } catch { /* 保持上次数据 */ }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    fetchAuctionData<AuctionSummary>('auctions/community-summary', controller.signal)
      .then(data => { if (!controller.signal.aborted) setAuctionCounts(data.counts); })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  // N4: 刷新/直接访问不丢现场——页签与搜索词记在 sessionStorage（同会话有效，
  // 不污染 URL；带 community 参数的分享链接仍由 URL effect 优先接管）。
  // 恢复放在挂载 effect 里做: 首帧必须与 SSR 一致('map'/''), 否则 hydration 不一致。
  const [activeTab, setActiveTab] = useState<AppTab>('map');
  // 收录审核与小区数据维护是顶层两个页签，各自进入名单工作区的不同入口。
  const [managementMode, setManagementMode] = useState('admitted');
  // 价格详情页签: 由小区卡片点入; URL 带 community 参数时刷新/直接访问也能落在该页签。
  // 组件本身从 URL 读参, state 只用于生成重挂载 key（连开两个小区时换内容）。
  const [priceDetail, setPriceDetail] = useState<{
    communityId: string; source: PriceSource; month: string | null;
  } | null>(null);
  const switchTab = useCallback((tab: AppTab) => {
    if (tab === 'review') setManagementMode('admitted');
    if (tab === 'maintenance') setManagementMode('rental');
    setActiveTab(tab);
  }, []);
  // 打开价格详情: 同步 URL(分享/刷新/浏览器返回), 再切页签——不整页跳走。
  const openPriceDetail = useCallback((communityId: string, source: PriceSource, month?: string | null) => {
    const params = new URLSearchParams({ community: communityId, source });
    if (month) params.set('month', month);
    window.history.pushState({}, '', `${window.location.pathname}?${params.toString()}`);
    setPriceDetail({ communityId, source, month: month ?? null });
    setActiveTab('prices');
  }, []);
  // R9: 「返回地图」要真正离开价格详情——同时清 state 与 URL 上的 community 参数，
  // 否则「价格详情」页签与「5」快捷键还指着刚关掉的详情，URL 分享出去的也还是旧小区
  const closePriceDetail = useCallback(() => {
    setPriceDetail(null);
    const params = new URLSearchParams(window.location.search);
    if (params.has('community')) {
      params.delete('community');
      params.delete('source');
      params.delete('month');
      const qs = params.toString();
      window.history.replaceState({}, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
    }
    switchTab('map');
  }, [switchTab]);
  // 首帧读取 URL: /map/?community=… 直接落在价格详情页签（分享链接/刷新场景）。
  // URL 带 community 时本会话以分享链接为准, 会话现场恢复不得覆盖它
  let urlCommunityPresent = false;
  useEffect(() => {
    const applyUrl = () => {
      const search = new URLSearchParams(window.location.search);
      const community = search.get('community');
      if (!community) return;
      urlCommunityPresent = true;
      setPriceDetail({
        communityId: community,
        source: parseSource(search.get('source')),
        month: search.get('month'),
      });
      setActiveTab('prices');
    };
    applyUrl();
    window.addEventListener('popstate', applyUrl);
    return () => window.removeEventListener('popstate', applyUrl);
  }, []);
  useEffect(() => {
    const open = () => { setManagementMode('auctions'); setActiveTab('maintenance'); };
    window.addEventListener('housing-open-community-review', open);
    return () => window.removeEventListener('housing-open-community-review', open);
  }, []);
  // 键盘效率: 数字键 1–7 按页签顺序快速切换（输入控件聚焦时不触发，避免误触）
  useEffect(() => {
    const TAB_ORDER: AppTab[] = ['map', 'dashboard', 'market', 'auction', 'prices', 'review', 'maintenance'];
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      const n = Number(event.key);
      if (!Number.isInteger(n) || n < 1 || n > TAB_ORDER.length) return;
      const tab = TAB_ORDER[n - 1];
      if (tab === 'prices' && priceDetail === null) return;
      switchTab(tab);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [priceDetail, switchTab]);
  const [auctionRefreshVersion, setAuctionRefreshVersion] = useState(0);
  const [auctionMapError, setAuctionMapError] = useState<string | null>(null);
  const [selectedCommunity, setSelectedCommunity] = useState<Community | null>(null);
  // 数据看板"查看"触发的地图定位信号 (key 用时间戳, 同一小区重复点击也能再次触发)
  const [mapFocus, setMapFocus] = useState<{ lng: number; lat: number; key: number } | null>(null);
  const [visiblePOITypes, setVisiblePOITypes] = useState<Set<POIType>>(
    new Set(['subway', 'school', 'mall'] as POIType[])
  );
  const [schoolLevels, setSchoolLevels] = useState<Set<SchoolLevel>>(
    new Set(['primary', 'middle'] as SchoolLevel[])   // 默认只开小学+中学(学区房主场景)
  );
  // F5: 折叠的 POI 图层标题上显示已开图层数, 折叠状态下也能感知图层是开着的
  const poiLayerCount = (Object.keys(POI_CONFIG) as POIType[])
    .filter(t => t !== 'bus' && t !== 'school' && visiblePOITypes.has(t)).length
    + (schoolLevels.size > 0 ? 1 : 0);
  const [searchQuery, setSearchQuery] = useState('');
  // N4: 挂载后恢复会话现场——必须先读后写, 所以恢复 effect 声明在持久化 effect 之前,
  // 且持久化等恢复完成再写入, 避免首帧把刚保存的现场覆盖成默认值
  const [sessionRestored, setSessionRestored] = useState(false);
  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem(HMAP_SESSION_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as { tab?: unknown; search?: unknown };
        if (typeof saved.search === 'string' && saved.search) setSearchQuery(saved.search);
        const tab = saved.tab;
        if (!urlCommunityPresent && (tab === 'map' || tab === 'dashboard' || tab === 'market' || tab === 'auction' || tab === 'review' || tab === 'maintenance')) {
          setActiveTab(tab);
        }
      }
    } catch { /* 损坏的会话数据忽略 */ }
    setSessionRestored(true);
  }, []);
  useEffect(() => {
    if (!sessionRestored) return;
    try { window.sessionStorage.setItem(HMAP_SESSION_KEY, JSON.stringify({ tab: activeTab, search: searchQuery })); } catch { /* 隐私模式下不可用, 忽略 */ }
  }, [activeTab, searchQuery, sessionRestored]);
  // 区筛选: 全部 / 滨江 / 萧山 (district 字段取值"滨江"/"萧山", 后端已按围栏过滤下发)
  const [districtFilter, setDistrictFilter] = useState<DistrictFilter>('all');
  const [streetFilter, setStreetFilter] = useState('');
  // 默认仅住宅类（与旧后端白名单口径一致，默认视野不变）；商办类需手动勾选类型或"全部"
  const [propertyTypes, setPropertyTypes] = useState<Set<string>>(
    new Set(['住宅', '别墅', '排屋'])
  );
  const [priceMode, setPriceMode] = useState<PriceMode>('all');
  // 房源类型切换: 只改变地图上可见的小区集合, 不动中心/缩放/搜索/区域/物业类型/POI 图层
  const [marketMode, setMarketMode] = useState<MarketMode>('all');
  // 附近二手房比较的锚点(新房项目 id): 展开时地图切到「全部」, 锚点与其它筛选保持不变
  const [nearbyAnchorId, setNearbyAnchorId] = useState<string | null>(null);
  // 窄屏默认收起控制面板: 面板是覆盖式浮层, 展开时会盖住地图上的小区标记,
  // 而窄屏上标记很小、很难避开, 所以默认让地图占满视口, 需要筛选时再展开。
  // R8: 初值必须与 SSR 一致(false), 窄屏收起改在挂载 effect 里做——惰性初值读
  // matchMedia 会导致窄屏下 hydration 不一致(面板把手的 aria/箭头服务端客户端不同)。
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  useEffect(() => {
    if (window.matchMedia('(max-width: 768px)').matches) setPanelCollapsed(true);
  }, []);
  const [communities, setCommunities] = useState<Community[]>([]);
  const [mapStats, setMapStats] = useState<MapAdmissionStats | null>(null);
  const [loading, setLoading] = useState(true);
  // F1: 首取失败要可恢复, 不能永远停在加载态
  const [loadError, setLoadError] = useState(false);
  // F14b: 地图页没有数据可画时, 默认展开的控制栏只会挡路——空态出现时自动收起,
  // 有数据的展开偏好不受影响（用户手动展开过之后 length>0 不再触发）
  useEffect(() => {
    // 与 RentalAssociationReview 同款写法: effect 体不直接同步 setState, 微任务里再收起
    if (activeTab === 'map' && !loading && !loadError && communities.length === 0) {
      void Promise.resolve().then(() => setPanelCollapsed(true));
    }
  }, [activeTab, loading, loadError, communities.length]);
  // 数据看板的筛选/分页/排序状态: 提到主组件, 切到地图不卸载看板组件时仍能保留
  const [dashPage, setDashPage] = useState(1);
  const [dashPrice, setDashPrice] = useState('');
  const [dashScore, setDashScore] = useState('');
  // 看板的房源类型筛选: 全部 / 二手房 / 新房项目 / 房源类型待核实
  const [dashMarket, setDashMarket] = useState<DashMarketFilter>('all');
  const [dashSortKey, setDashSortKey] = useState<DashSortKey>('total_score');
  const [dashSortOrder, setDashSortOrder] = useState<'asc' | 'desc'>('desc');
  // 标记"刚从看板点过查看", 地图页显示返回按钮; 点击返回后清除
  const [cameFromDashboard, setCameFromDashboard] = useState(false);

  // R9: 主数据最近一次拉取成功时刻。看板全局「更新于」用它——
  // 快照日期是"价格数据是哪天的"，更新于回答"这份列表是几时几分从后端拿到的"
  const [dataLoadedAt, setDataLoadedAt] = useState<Date | null>(null);
  // 加载小区数据 (F1: 失败进 loadError 而非静默停在加载态; 重试走同一入口)
  const loadCommunities = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    fetchCommunities().then(({ communities, stats, ok }) => {
      if (!ok) {
        setLoadError(true);
        return;
      }
      setCommunities(communities);
      setMapStats(stats);
      setDataLoadedAt(new Date());
      setLoading(false);
    });
  }, []);
  // 与 RentalAssociationReview 同款写法: effect 体不直接同步 setState, 微任务里再拉取
  useEffect(() => {
    void Promise.resolve().then(loadCommunities);
  }, [loadCommunities]);

  // 加载地铁路线 + 地铁站 (OSM 数据, 一次即可, 不随筛选变化)
  const [transit, setTransit] = useState<{ routes: import('@/components/map/BinjiangMap').TransitRoute[]; stops: import('@/components/map/BinjiangMap').TransitStop[] } | null>(null);
  useEffect(() => {
    fetch('/api/map/transit').then(r => r.json()).then(d => {
      if (d.success) setTransit(d.data);
    }).catch(() => {});
  }, []);

  // 数据最新快照日期 (取所有价格快照的最大日期, 避免硬编码过期文案)
  const latestSnapshot = useMemo(
    () => communities.reduce((m, c) => (c.price.snapshot_date > m ? c.price.snapshot_date : m), ''),
    [communities]
  );

  const togglePOIType = useCallback((type: POIType) => {
    setVisiblePOITypes(prev => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  }, []);

  const toggleSchoolLevel = useCallback((level: SchoolLevel) => {
    setSchoolLevels(prev => {
      const next = new Set(prev);
      if (next.has(level)) next.delete(level);
      else next.add(level);
      return next;
    });
  }, []);

  // 地图侧播报 (F6/F9/F12): 刷新完成、搜索命中、筛选回退, 6 秒自消
  const [refreshDoneNotice, setRefreshDoneNotice] = useState<string | null>(null);
  const [mapDataNotice, setMapDataNotice] = useState<string | null>(null);
  const togglePropertyType = useCallback((type: string) => {
    // "全部"与其他类型互斥: 点击即重置为全部
    if (type === '全部') {
      setPropertyTypes(new Set(['全部']));
      return;
    }
    const next = new Set(propertyTypes);
    next.delete('全部');
    if (next.has(type)) next.delete(type);
    else next.add(type);
    // 具体类型全部取消时回到"全部"
    if (next.size === 0) {
      next.add('全部');
      // F12: 静默重置会被当成 bug, 回退时播报一次 (6 秒自消)
      setMapDataNotice('物业类型已全部取消，已恢复显示全部类型');
    }
    setPropertyTypes(next);
  }, [propertyTypes]);

  // —— 价格数据刷新 (R3/R5): 页面加载即查询任务 -> 运行中轮询 -> 终态重拉数据 ——
  // 任务与数量同源 GET /api/map/refresh (job + eligible/missing), 不额外发请求;
  // 覆盖定时任务已启动、页面重新打开等"进门即有任务"的场景。
  const [refreshJob, setRefreshJob] = useState<RefreshJobView | null>(null);
  const [refreshCounts, setRefreshCounts] = useState<{ eligible: number | null; missing: number | null }>({
    eligible: null,
    missing: null,
  });
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!refreshDoneNotice) return;
    const t = setTimeout(() => setRefreshDoneNotice(null), 6000);
    return () => clearTimeout(t);
  }, [refreshDoneNotice]);
  useEffect(() => {
    if (!mapDataNotice) return;
    const t = setTimeout(() => setMapDataNotice(null), 6000);
    return () => clearTimeout(t);
  }, [mapDataNotice]);

  // eligible/missing 只有 GET 响应带; POST/轮询响应没有这两个字段,
  // 不覆盖已加载数量 (轮询也不重复取, R5: 服务端每次全量重算, 较重)。
  const applyRefreshPayload = useCallback((data: unknown, updateCounts: boolean): RefreshJobView => {
    const job = normalizeRefreshJob(data);
    setRefreshJob(job);
    if (updateCounts) setRefreshCounts(normalizeRefreshCounts(data));
    return job;
  }, []);

  useEffect(() => {
    fetch('/api/map/refresh')
      .then(res => res.json())
      .then(d => { if (d?.success && d.data) applyRefreshPayload(d.data, true); })
      .catch(() => { /* 数量未加载时补齐按钮不禁用, 下次操作自然重试 */ });
  }, [applyRefreshPayload]);

  const startRefresh = useCallback(async (mode: 'all' | 'missing') => {
    setRefreshNotice(null);
    try {
      const res = await fetch(`/api/map/refresh?mode=${mode}`, { method: 'POST' });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d?.success) {
        // 409: 已有任务运行, 或目标为空 (如"没有缺少价格的小区"); 422: mode 非法。
        // F11: 不向用户暴露 HTTP 状态码, 服务端错误文案已是人话, 优先展示
        setRefreshNotice(d?.error || '触发刷新失败，请稍后重试');
        return;
      }
      // POST data 不是 job 快照(只有 total/mode/backupFile):
      // 200 即任务已启动, 合成乐观 running 视图, loading 立即出现并启动轮询
      applyRefreshPayload(refreshJobFromStartPayload(d.data), false);
    } catch {
      setRefreshNotice('触发刷新失败');
    }
  }, [applyRefreshPayload]);

  const stopRefresh = useCallback(async () => {
    try { await fetch('/api/map/refresh', { method: 'DELETE' }); } catch { /* 轮询会拿到终态 */ }
  }, []);

  useEffect(() => {
    if (!refreshJob?.running) return;
    const timer = setInterval(async () => {
      try {
        const res = await fetch('/api/map/refresh');
        const d = await res.json();
        if (!d?.success || !d.data) return;
        const job = applyRefreshPayload(d.data, false);
        if (job.phase === 'done') {
          const { communities, stats, ok } = await fetchCommunities();
          if (!ok) return;
          setCommunities(communities);
          setMapStats(stats);
          setDataLoadedAt(new Date());
          setLoading(false);
          setLoadError(false);
          // F6: 重绘是静默的, 播报一次"图已经变了"
          setRefreshDoneNotice(`价格刷新完成，${communities.length} 个小区已按最新数据重绘`);
        }
      } catch { /* 网络抖动, 下个周期重试 */ }
    }, 3000);
    return () => clearInterval(timer);
  }, [refreshJob?.running, applyRefreshPayload]);

  // 过滤结果用 memo 固定引用: 否则每次渲染都换新数组, 地图图层会被整层重建
  const propertyCommunities = useMemo(() => communities.filter(c =>
    propertyTypes.has('全部') || propertyTypes.has(c.property_type ?? '')
  ), [communities, propertyTypes]);
  const filteredCommunities = useMemo(() => propertyCommunities.filter(c =>
    c.community_name.toLowerCase().includes(searchQuery.toLowerCase()) &&
    matchesArea(c, districtFilter, streetFilter)
  ), [propertyCommunities, searchQuery, districtFilter, streetFilter]);
  const mapBounds = useMemo(() => areaBounds(districtFilter, streetFilter, communities),
    [districtFilter, streetFilter, communities]);
  const mapCommunities = filteredCommunities;

  // F9: 搜索无匹配时给一个可见提示, 而不是让用户对着空地图猜 (派生值, 不走 effect)
  const searchNotice = useMemo(() => {
    if (activeTab !== 'map' || loading) return null;
    const q = searchQuery.trim();
    if (!q) return null;
    return filteredCommunities.length === 0
      ? `没有名称含「${q}」的小区，试试更短的名字或清空搜索`
      : `名称含「${q}」的小区共 ${filteredCommunities.length} 个`;
  }, [searchQuery, filteredCommunities.length, activeTab, loading]);
  // 房源类型切换叠加在其它筛选之后; 未知房源类型只在「全部」里出现
  const marketVisible = useMemo(
    () => visibleCommunities(mapCommunities, marketMode),
    [mapCommunities, marketMode]
  );
  // 切换控件上的计数: 口径与可见集合一致, 未知单独标出来
  const marketCounts = useMemo(() => {
    let secondHand = 0;
    let newHouse = 0;
    let unknown = 0;
    for (const c of mapCommunities) {
      const state = marketStateOf(c);
      if (state === 'second_hand') secondHand++;
      else if (state === 'new_house') newHouse++;
      else unknown++;
    }
    return { visible: marketVisible.length, second_hand: secondHand, new_house: newHouse, unknown };
  }, [mapCommunities, marketVisible]);
  // 图例里的签/挂计数是二手专属口径: 新房与待核实房源类型不参与
  const secondHandPriceCounts = useMemo(() => {
    let deal = 0;
    let listing = 0;
    for (const c of marketVisible) {
      if (!isSecondHand(c)) continue;
      if (c.price.deal_avg_price != null) deal++;
      if (c.price.listing_avg_price != null) listing++;
    }
    return { deal, listing };
  }, [marketVisible]);
  const secondHandWithDealPrice = secondHandPriceCounts.deal;
  const secondHandWithListingPrice = secondHandPriceCounts.listing;
  // 收录口径一行说明: 收录/展示/未展示, 未展示原因放悬浮说明 (不筛选依赖, 数据集级事实)
  const admissionLine = mapStats ? formatAdmissionStats(mapStats) : null;

  // 跨小区去重后的可见 POI（同一地铁站/学校会出现在多个小区的周边列表里）
  // 地图绘制以覆盖范围围栏 (滨江 ∪ 萧山接壤板块多边形) 为地理围栏, 矩形 bbox 会误伤区外设施;
  // 弹窗周边配套不受此限, 保留周边宽框数据
  const visiblePOIs = useMemo<MapPOI[]>(() => {
    const seen = new Map<string, MapPOI>();
    for (const c of communities) {
      for (const poi of c.pois) {
        const type = poi.type as MapPOI['type'];
        if (!poi.latitude || !poi.longitude) continue;
        if (!isInScope(poi.longitude, poi.latitude)) continue;

        if (type === 'school') {
          // 学段多选: 培训机构类噪音(null)不绘制
          const level = getSchoolLevel(poi.name);
          if (!level || !schoolLevels.has(level)) continue;
          const key = `${type}|${poi.name}`;
          if (!seen.has(key)) {
            seen.set(key, { name: poi.name, type, latitude: poi.latitude, longitude: poi.longitude, level });
          }
        } else {
          if (!visiblePOITypes.has(type)) continue;
          const key = `${type}|${poi.name}`;
          if (!seen.has(key)) {
            seen.set(key, { name: poi.name, type, latitude: poi.latitude, longitude: poi.longitude });
          }
        }
      }
    }
    return Array.from(seen.values());
  }, [communities, visiblePOITypes, schoolLevels]);

  const handleCommunityClick = useCallback((community: Community) => {
    setSelectedCommunity(community);
  }, []);

  // 从看板/法拍跳到地图时, 若目标被当前房源类型过滤掉, 放开到「全部」, 免得刚打开就被收起
  const ensureMarketVisible = useCallback((community: Community) => {
    if (visibleCommunities([community], marketMode).length === 0) setMarketMode('all');
  }, [marketMode]);

  // R10: 最近查看的小区（localStorage 持久化, 最多 5 个）——地图面板一键回定位,
  // 免得在几十个点里重新找刚看过的小区
  const [recentCommunities, setRecentCommunities] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    // 挂载后恢复, 避免服务端渲染与客户端首帧不一致; 损坏/形状不对的条目直接丢弃
    try {
      const raw = window.localStorage.getItem('housing-map-recent-communities');
      if (!raw) return;
      const list = JSON.parse(raw) as unknown;
      if (Array.isArray(list)) {
        setRecentCommunities(list
          .filter((r): r is { id: string; name: string } => !!r && typeof (r as { id?: unknown }).id === 'string' && typeof (r as { name?: unknown }).name === 'string')
          .slice(0, 5));
      }
    } catch { /* 损坏的存储当作没有 */ }
  }, []);
  // 名录加载后清理已不存在的小区条目, 免得点击静默失效
  useEffect(() => {
    if (!communities.length) return;
    setRecentCommunities(prev => {
      if (!prev.length) return prev;
      const known = new Set(communities.map(c => String(c.community_id)));
      const next = prev.filter(r => known.has(r.id));
      if (next.length === prev.length) return prev;
      try { window.localStorage.setItem('housing-map-recent-communities', JSON.stringify(next)); } catch { /* 存储满/禁用 */ }
      return next;
    });
  }, [communities]);
  useEffect(() => {
    const id = selectedCommunity?.community_id;
    const name = selectedCommunity?.community_name;
    if (!id || !name) return;
    setRecentCommunities(prev => {
      const next = [{ id: String(id), name }, ...prev.filter(r => r.id !== String(id))].slice(0, 5);
      try { window.localStorage.setItem('housing-map-recent-communities', JSON.stringify(next)); } catch { /* 存储满/禁用 */ }
      return next;
    });
  }, [selectedCommunity]);
  // 缺失地块轮廓:生成 → 预览 → 确认应用 → 撤销
  // 预览态按小区存档: 切到别的小区即自动退出预览, 不用 effect 重置状态
  const [previewCommunityId, setPreviewCommunityId] = useState<string | null>(null);
  const changeArea = useCallback((district: DistrictFilter, street = '') => {
    setDistrictFilter(district);
    setStreetFilter(street);
    setDashPage(1);
    setMapFocus(null);
    setSelectedCommunity(null);
    setNearbyAnchorId(null);
    setPreviewCommunityId(null);
  }, []);
  const focusCommunityById = useCallback((id: string) => {
    const community = communities.find(c => String(c.community_id) === id);
    if (!community) return;
    setSearchQuery('');
    changeArea('all');
    setPropertyTypes(new Set(['全部']));
    setCameFromDashboard(false);
    ensureMarketVisible(community);
    setSelectedCommunity(community);
    setActiveTab('map');
    if (community.latitude && community.longitude) setMapFocus({ lng: community.longitude, lat: community.latitude, key: Date.now() });
  }, [communities, ensureMarketVisible, changeArea]);

  const [referenceVisibility, setReferenceVisibility] = useState<{ communityId: string; visible: boolean } | null>(null);
  const [positionFocus, setPositionFocus] = useState<{ communityId: string; key: number } | null>(null);
  const [boundaryNotice, setBoundaryNotice] = useState<string | null>(null);
  const boundaryPreviewOpen = !!selectedCommunity && previewCommunityId === selectedCommunity.community_id;
  const showReferenceBuildings = !!selectedCommunity
    && referenceVisibility?.communityId === selectedCommunity.community_id
    && referenceVisibility.visible;

  // 房源类型切换: 只改变可见集合; 当前选中的对象被切掉时顺手收起它的详情与临时图层
  const changeMarketMode = useCallback((next: MarketMode) => {
    setMarketMode(next);
    setSelectedCommunity(prev => (
      prev && visibleCommunities([prev], next).length === 0 ? null : prev
    ));
    setPreviewCommunityId(null);
    // 离开「全部」时没有二手房可比较, 比较锚点一并清掉
    if (next !== 'all') setNearbyAnchorId(null);
  }, []);

  // 展开附近二手房: 切到「全部」让二手房可见, 但保留新房锚点与其它筛选条件
  const toggleNearby = useCallback((communityId: string) => {
    setNearbyAnchorId(prev => (prev === communityId ? null : communityId));
    setMarketMode(prev => (prev === 'all' ? prev : 'all'));
  }, []);

  // 附近列表的筛选条件说明: 列表结果受这些条件影响, 必须一起展示出来
  const nearbyFilterSummary = useMemo(() => {
    const parts: string[] = [];
    parts.push(searchQuery.trim() ? `名称含「${searchQuery.trim()}」` : '名称不限');
    parts.push(districtFilter === 'all' ? '全部区域' : `区域 ${districtFilter}`);
    if (streetFilter) parts.push(streetFilter);
    parts.push(propertyTypes.has('全部') ? '全部物业类型' : `物业类型 ${[...propertyTypes].join('/')}`);
    return parts.join(' · ');
  }, [searchQuery, districtFilter, streetFilter, propertyTypes]);

  // 比较锚点(新房项目): 选中附近二手房后仍要能找回这个锚点, 否则用户不知道在跟谁比
  const nearbyAnchor = useMemo(
    () => (nearbyAnchorId ? communities.find(c => c.community_id === nearbyAnchorId) ?? null : null),
    [nearbyAnchorId, communities]
  );

  const boundaryWorkflow = useBoundaryWorkflow(selectedCommunity?.community_id ?? null, () => {
    setPreviewCommunityId(null);  // 应用或撤销后回到摘要, 预览态不再挂着
    void fetchCommunities().then(({ communities, stats, ok }) => {
      if (!ok) {
        // 轮廓已保存, 只是地图数据没刷新回来 —— 不能报成保存失败
        setBoundaryNotice('轮廓已保存，但地图刷新失败，请刷新页面查看最新轮廓。');
        return;
      }
      setBoundaryNotice(null);
      setCommunities(communities);
      setMapStats(stats);
      setDataLoadedAt(new Date());
    });
  });

  const boundaryView: BoundaryPanelView = {
    state: boundaryWorkflow.state,
    candidate: boundaryWorkflow.candidate,
    jobPhase: boundaryWorkflow.job?.phase ?? boundaryWorkflow.state?.job?.phase ?? null,
    jobError: boundaryWorkflow.job?.error_message ?? boundaryWorkflow.state?.latest_job?.error_message ?? null,
    jobErrorCode: boundaryWorkflow.job?.error_code ?? boundaryWorkflow.state?.latest_job?.error_code ?? null,
    loading: boundaryWorkflow.loading,
    busy: boundaryWorkflow.busy,
    error: boundaryWorkflow.error,
  };

  const boundaryActions: BoundaryWorkflowActions = {
    startEstimate: boundaryWorkflow.startEstimate,
    applyCandidate: boundaryWorkflow.applyCandidate,
    rejectCandidate: boundaryWorkflow.rejectCandidate,
    revert: boundaryWorkflow.revert,
  };

  const openBoundaryPreview = useCallback(() => {
    if (!selectedCommunity) return;
    setPreviewCommunityId(selectedCommunity.community_id);
    const position = boundaryWorkflow.candidate?.position;
    if (position) setMapFocus({ lng: position[0], lat: position[1], key: Date.now() });
  }, [boundaryWorkflow.candidate, selectedCommunity]);

  // 去核对定位: 复用收录审核页里的定位面板, 不新增第二套定位逻辑
  const openPositionForCommunity = useCallback((communityId: string) => {
    setPreviewCommunityId(null);
    setSelectedCommunity(null);
    setPositionFocus({ communityId, key: Date.now() });
    switchTab('review');
  }, [switchTab]);

  const boundaryPreview: BoundaryPreview | null =
    boundaryPreviewOpen && boundaryWorkflow.candidate
      ? {
          communityId: boundaryWorkflow.candidate.community_id,
          rings: boundaryWorkflow.candidate.rings,
          referenceBuildings: boundaryWorkflow.candidate.reference_buildings,
          showReferences: showReferenceBuildings,
          position: boundaryWorkflow.candidate.position,
        }
      : null;

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      <AppHeader
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        activeTab={activeTab}
        latestSnapshot={latestSnapshot}
        refresh={{
          job: refreshJob,
          eligible: refreshCounts.eligible,
          missing: refreshCounts.missing,
          notice: refreshNotice,
          onRefresh: startRefresh,
          onStopRefresh: stopRefresh,
        }}
      />

      {/* Tab 导航 */}
      <div style={{ background: 'var(--bg-surface)', padding: '12px 20px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
        <AppTabs active={activeTab} onChange={switchTab} showPriceTab={priceDetail !== null} />
        {/* F9: 数据流水线只散落在三个空态提示里, 在导航栏给一句可展开的总览 */}
        <details className="pipeline-hint" style={{ marginLeft: 'auto' }}>
          <summary>数据怎么来的？</summary>
          <div>收录采集 → 审核收录 → 价格采集 → 地图/看板展示。采集与刷新入口在「小区数据维护」页。</div>
          {/* R10: 任务型引导 + 触屏可达的快捷键提示（title 悬停通道在触屏上够不着） */}
          <div style={{ marginTop: 4 }}>想看价格：先到「小区收录审核」启动「收录采集」，审核收录后到「小区数据维护」点「刷新已收录」。</div>
          <div style={{ marginTop: 4 }}>键盘数字键 1–7 可直接切页签；Esc 可退出弹框与价格详情。</div>
        </details>
      </div>

      {/* F1': 收起时控制面板滑出视口 (absolute, 在容器右侧之外), 容器横向裁剪掉它,
          否则 288px 的横向滚动带会出现在整个页面上。overflow-y 显式 visible,
          避免 overflow-x:hidden 把 y 轴隐式抬成 auto 影响弹框/提示。 */}
      {/* N5: 给读屏用户一个内容大纲——每页签一个视觉隐藏的 h2 + main 地标; 不新增任何可见标签 */}
      <div role="main" style={{ flex: 1, position: 'relative', display: 'flex', overflowX: 'hidden' }}>
        <h2 className="visually-hidden">{activeTab === 'map' ? '地图查看' : activeTab === 'dashboard' ? '数据看板' : activeTab === 'market' ? '二手房全览' : activeTab === 'auction' ? '法拍数据' : activeTab === 'prices' ? '价格详情' : activeTab === 'review' ? '小区收录审核' : '小区数据维护'}</h2>
        {activeTab === 'review' || activeTab === 'maintenance' ? <CommunityManagement key={`${activeTab}:${managementMode}`} initialMode={managementMode} focusPosition={positionFocus} onChanged={() => {
          setSelectedCommunity(null);
          void fetchCommunities().then(({ communities, stats, ok }) => {
            if (!ok) return;
            setCommunities(communities);
            setMapStats(stats);
            setDataLoadedAt(new Date());
            setLoadError(false);
          });
          window.dispatchEvent(new Event('housing-rental-data-changed'));
          setAuctionRefreshVersion(v => v + 1);
        }} /> : activeTab === 'auction' ? (
          <div style={{ flex: 1, minWidth: 0 }}>
            {auctionMapError && <p role="alert" className="auction-note">{auctionMapError}</p>}
            <AuctionDataList refreshVersion={auctionRefreshVersion} onChanged={() => { setAuctionRefreshVersion(v => v + 1); void loadAuctionCounts(); }} onView={(id) => {
              const community = communities.find(c => String(c.community_id) === id);
              if (!community) { setAuctionMapError('该小区暂未在地图名录中，仍可查看法拍记录。'); return; }
              setAuctionMapError(null);
              setSearchQuery('');
              changeArea('all');
              setPropertyTypes(new Set(['全部']));
              setCameFromDashboard(false);
              ensureMarketVisible(community);
              setSelectedCommunity(community);
              setActiveTab('map');
              if (community.latitude && community.longitude) setMapFocus({ lng: community.longitude, lat: community.latitude, key: Date.now() });
            }} />
          </div>
        ) : activeTab === 'prices' ? (
          <div style={{ flex: 1, overflowY: 'auto' }}>
            <PriceDetailPage
              key={priceDetail ? `${priceDetail.communityId}/${priceDetail.source}/${priceDetail.month ?? ''}` : 'empty'}
              basePath={typeof window !== 'undefined' ? window.location.pathname : '/map/'}
              onBack={closePriceDetail}
            />
          </div>
        ) : activeTab === 'market' ? (
          <div style={{ flex: 1, overflowY: 'auto' }}><SecondHandOverview onOpenPriceDetail={(communityId, month) => openPriceDetail(communityId, 'signed', month)} globalQuery={searchQuery} onGlobalQueryChange={setSearchQuery} /></div>
        ) : activeTab === 'dashboard' ? (
          <div style={{ flex: 1, overflowY: 'auto' }}>
            <DashboardPage
              communities={propertyCommunities}
              dataLoadedAt={dataLoadedAt}
              searchQuery={searchQuery}
              onClearSearch={() => setSearchQuery('')}
              page={dashPage} setPage={setDashPage}
              districtFilter={districtFilter} onAreaChange={changeArea}
              subdistrictFilter={streetFilter}
              priceFilter={dashPrice} setPriceFilter={setDashPrice}
              scoreFilter={dashScore} setScoreFilter={setDashScore}
              marketFilter={dashMarket} setMarketFilter={setDashMarket}
              sortKey={dashSortKey} setSortKey={setDashSortKey}
              sortOrder={dashSortOrder} setSortOrder={setDashSortOrder}
              onView={(c) => {
                // 看板按房源类型筛选后跳地图: 地图的房源类型切换跟着看板走,
                // 否则点开一个新房项目, 地图却停在「二手房」把它藏起来。
                if (dashMarket === 'second_hand' || dashMarket === 'new_house') {
                  setMarketMode(dashMarket);
                } else {
                  ensureMarketVisible(c);
                }
                setSelectedCommunity(c);
                setCameFromDashboard(true);
                setActiveTab('map');
                if (c.latitude && c.longitude) {
                  setMapFocus({ lng: c.longitude, lat: c.latitude, key: Date.now() });
                }
              }}
            />
          </div>
        ) : (
          <>
            {/* 地图侧状态播报 (F6/F9/F12): 搜索命中(派生)、筛选回退、刷新完成, 6 秒自消。
                F14: 播报与「返回看板」共用顶部居中槽位, 统一放进一个 flex 纵列容器,
                同屏时上下堆叠而不是互相叠压 */}
            {(mapDataNotice || refreshDoneNotice || searchNotice || cameFromDashboard) && (
              <div style={{
                position: 'absolute', top: '16px', left: '50%', transform: 'translateX(-50%)',
                zIndex: 210, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px',
              }}>
                {cameFromDashboard && (
                  <button
                    style={{
                      padding: '8px 16px', borderRadius: '999px',
                      background: 'var(--bg-surface)', border: '1px solid var(--accent-warm)',
                      boxShadow: '0 4px 16px rgba(0,0,0,0.12)',
                      fontSize: '13px', cursor: 'pointer',
                      display: 'flex', alignItems: 'center', gap: '6px',
                      color: 'var(--accent-warm)',
                    }}
                    onClick={() => {
                      setSelectedCommunity(null);
                      setCameFromDashboard(false);
                      setActiveTab('dashboard');
                    }}
                  >
                    ← 返回数据看板
                  </button>
                )}
                {(mapDataNotice || refreshDoneNotice || searchNotice) && (
                  <div style={{
                    maxWidth: 'min(560px, calc(100vw - 32px))',
                    padding: '8px 16px', borderRadius: '999px',
                    background: 'var(--bg-surface)', border: '1px solid var(--border)',
                    boxShadow: '0 4px 16px rgba(0,0,0,0.12)',
                    fontSize: '13px', color: 'var(--text-primary)',
                  }}>
                    <p role="status" style={{ margin: 0 }}>{refreshDoneNotice ?? mapDataNotice ?? searchNotice}</p>
                  </div>
                )}
              </div>
            )}
            {/* 比较锚点提示: 选中附近二手房后仍要能找回新房项目这个锚点 */}
            {nearbyAnchor && selectedCommunity?.community_id !== nearbyAnchor.community_id && (
              <div className="nh-compare-bar" role="status">
                <span>正在与新房项目「{nearbyAnchor.community_name}」比较</span>
                <button
                  onClick={() => {
                    setSelectedCommunity(nearbyAnchor);
                    setMarketMode('all');
                  }}
                >
                  返回附近比较
                </button>
                <button onClick={() => setNearbyAnchorId(null)} aria-label="结束附近比较">结束比较</button>
              </div>
            )}
            {boundaryNotice && (
              <p className="auction-note" role="status">{boundaryNotice}</p>
            )}
            {loading ? (
              // F14: 加载文字放进 role=status, 屏幕阅读器首屏也能感知
              <div role="status" style={{
                position: 'absolute', inset: 0,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: 'var(--text-muted)', fontSize: '14px',
                gap: '10px',
              }}>
                <div className="boundary-spinner" aria-hidden="true" />
                加载地图数据中...
              </div>
            ) : loadError ? (
              // F1: 首取失败给出错误与重试, 不再永远转圈
              <div style={{
                position: 'absolute', inset: 0,
                display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
                gap: '12px', color: 'var(--text-muted)', fontSize: '14px',
              }}>
                <p role="alert" style={{ margin: 0 }}>地图数据加载失败，后端服务可能暂时不可用。</p>
                <button className="btn btn-primary" onClick={loadCommunities}>重试</button>
              </div>
            ) : (
              <>
                <BinjiangMap
                  communities={marketVisible}
                  bounds={mapBounds}
                  pois={visiblePOIs}
                  transit={transit ?? undefined}
                  onCommunityClick={handleCommunityClick}
                  selectedCommunity={selectedCommunity}
                  focus={mapFocus}
                  priceMode={priceMode}
                  auctionCounts={auctionCounts}
                  boundaryPreview={boundaryPreview}
                  onOpenDashboard={() => setActiveTab('dashboard')}
                />
                {/* F12: 数据为空/被筛空时在地图中央给可见空态, 别让用户对着空画布猜 */}
                {communities.length === 0 ? (
                  <div style={{ position: 'absolute', top: '42%', left: '50%', transform: 'translate(-50%, -50%)', zIndex: 150, pointerEvents: 'none' }}>
                    <div style={{
                      pointerEvents: 'auto',
                      background: 'var(--bg-surface)', border: '1px solid var(--border)',
                      borderRadius: '12px', padding: '20px 28px',
                      boxShadow: '0 8px 24px rgba(15, 23, 42, 0.12)',
                      textAlign: 'center', maxWidth: 'min(420px, calc(100vw - 64px))',
                    }}>
                      <p style={{ margin: '0 0 6px', fontSize: '15px', fontWeight: 600, color: 'var(--text-primary)' }}>还没有可展示的小区</p>
                      <p style={{ margin: '0 0 14px', fontSize: '13px', color: 'var(--text-muted)', lineHeight: 1.6 }}>
                        后台数据源还没有小区进入展示名录。先确认收录采集是否已运行，或查看收录审核里的名单进度。
                      </p>
                      <button className="btn btn-primary" onClick={() => switchTab('review')}>前往收录审核 →</button>
                    </div>
                  </div>
                ) : marketVisible.length === 0 && !searchQuery.trim() ? (
                  <div style={{ position: 'absolute', top: '42%', left: '50%', transform: 'translate(-50%, -50%)', zIndex: 150, pointerEvents: 'none' }}>
                    <div style={{
                      pointerEvents: 'auto',
                      background: 'var(--bg-surface)', border: '1px solid var(--border)',
                      borderRadius: '12px', padding: '16px 24px',
                      boxShadow: '0 8px 24px rgba(15, 23, 42, 0.12)',
                      textAlign: 'center',
                    }}>
                      <p style={{ margin: '0 0 12px', fontSize: '14px', color: 'var(--text-primary)' }}>没有符合当前筛选的小区</p>
                      <button
                        className="btn btn-secondary"
                        onClick={() => {
                          setSearchQuery('');
                          changeArea('all');
                          setPropertyTypes(new Set(['全部']));
                          setMarketMode('all');
                        }}
                      >
                        清除全部筛选
                      </button>
                    </div>
                  </div>
                ) : null}
              </>
            )}

            {/* 控制栏收起把手 */}
            <button
              className={`panel-toggle ${panelCollapsed ? 'collapsed' : ''}`}
              onClick={() => setPanelCollapsed(v => !v)}
              title={panelCollapsed ? '展开控制栏' : '收起控制栏'}
              aria-label={panelCollapsed ? '展开控制栏' : '收起控制栏'}
              aria-expanded={!panelCollapsed}
            >
              {panelCollapsed ? '‹' : '›'}
            </button>

            {/* 房源类型切换: 独立于可折叠面板, 窄屏收起面板时仍然可达。
                详情弹框打开时让位, 免得切换条压在弹框上点不到。 */}
            <div className={`market-mode-dock ${selectedCommunity ? 'with-detail' : ''}`}>
              <MarketModeFilter mode={marketMode} counts={marketCounts} onChange={changeMarketMode} />
            </div>

            {/* 右侧控制面板 */}
            <div className={`control-panel ${panelCollapsed ? 'collapsed' : ''}`} id="map-control-panel">
              <div className="panel-section">
                <div className="panel-title">区域</div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  {DISTRICTS.map(d => (
                    <button
                      key={d}
                      className={`poi-toggle ${districtFilter === d ? 'active' : ''}`}
                      style={{ padding: '4px 10px', fontSize: '12px' }}
                      aria-pressed={districtFilter === d}
                      onClick={() => changeArea(d)}
                    >
                      {d === 'all' ? '全部' : d}
                    </button>
                  ))}
                </div>
                <AreaSelect district={districtFilter} value={streetFilter} onChange={s => changeArea(districtFilter, s)} />
              </div>

              {recentCommunities.length > 0 && (
                <div className="panel-section">
                  <div className="panel-title">最近查看</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    {recentCommunities.map(r => (
                      <button key={r.id} className="map-recent-item"
                        title={`定位到 ${r.name}`}
                        onClick={() => focusCommunityById(r.id)}>{r.name}</button>
                    ))}
                  </div>
                </div>
              )}

              {/* F5: POI 图层默认收起, 面板首屏只留区域/价格口径; 展开按钮带已开图层数 */}
              <details className="panel-section panel-collapsible">
                <summary className="panel-title" aria-label={`POI 图层${poiLayerCount ? `（已开 ${poiLayerCount}）` : ''}`}>
                  POI 图层{poiLayerCount ? <span className="panel-badge">{poiLayerCount}</span> : null}
                </summary>
                <div className="map-poi-options">
                  {(Object.entries(POI_CONFIG) as [POIType, typeof POI_CONFIG[POIType]][])
                    .filter(([type]) => type !== 'bus' && type !== 'school')
                    .map(([type, config]) => (
                    <button
                      key={type}
                      className={`poi-toggle ${visiblePOITypes.has(type) ? 'active' : ''}`}
                      onClick={() => togglePOIType(type)}
                    >
                      <span className="dot" style={{ backgroundColor: config.color }} />
                      <span>{config.icon} {config.label}</span>
                    </button>
                  ))}

                  <div className="map-school-options">
                    <div className="map-school-label">🏫 学校（按学段）</div>
                    <div className="map-school-levels">
                      {(Object.entries(SCHOOL_LEVEL_LABELS) as [SchoolLevel, string][]).map(([level, label]) => (
                        <button
                          key={level}
                          className={`poi-toggle ${schoolLevels.has(level) ? 'active' : ''}`}
                          onClick={() => toggleSchoolLevel(level)}
                        >
                          <span className="dot" style={{ backgroundColor: SCHOOL_LEVEL_COLORS[level] }} />
                          <span>{label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </details>

              <div className="panel-section">
                <div className="panel-title map-price-heading">
                  价格口径
                  <details className="map-price-help">
                    <summary aria-label="价格口径说明">?</summary>
                    <div className="map-price-tooltip">
                      {priceMode === 'all' && '签=成交价, 挂=要价, 成交价通常低于要价 10-20%; 混合显示时跨小区比色注意口径'}
                      {priceMode === 'deal' && '仅显示有签约价的小区(真实成交口径), 其余灰色'}
                      {priceMode === 'listing' && '仅显示有挂牌价的小区(房东要价口径), 其余灰色'}
                    </div>
                  </details>
                </div>
                <div style={{ display: 'flex', gap: '6px', marginBottom: '4px' }}>
                  {([['all', '全部'], ['deal', '仅签约价'], ['listing', '仅挂牌价']] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      className={`poi-toggle ${priceMode === mode ? 'active' : ''}`}
                      style={{ padding: '4px 10px', fontSize: '12px' }}
                      onClick={() => setPriceMode(mode)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* F5: 物业类型默认只露 4 个常用项, 商办类收进「更多类型」, 面板不再一行 8 个 */}
              <div className="panel-section">
                <div className="panel-title">物业类型</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
                  {['全部', '住宅', '别墅', '排屋'].map(type => (
                    <button
                      key={type}
                      className={`poi-toggle ${propertyTypes.has(type) ? 'active' : ''}`}
                      style={{ padding: '4px 10px', fontSize: '12px' }}
                      onClick={() => togglePropertyType(type)}
                    >
                      {type}
                    </button>
                  ))}
                </div>
                <details className="panel-sub-more">
                  <summary>更多类型</summary>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                    {['写字楼', '公寓', '商贸', '其他'].map(type => (
                      <button
                        key={type}
                        className={`poi-toggle ${propertyTypes.has(type) ? 'active' : ''}`}
                        style={{ padding: '4px 10px', fontSize: '12px' }}
                        onClick={() => togglePropertyType(type)}
                      >
                        {type}
                      </button>
                    ))}
                  </div>
                </details>
              </div>
            </div>

            {/* 图例 (F14): 默认收成「图例」chip 点击展开, 不遮挡左下角 AMap ToolBar */}
            <details className="map-legend">
              <summary aria-label="展开或收起图例">图例</summary>
              <div className="map-legend-body">
              {admissionLine && (
                <div
                  style={{ fontSize: '11px', color: 'var(--text-muted)', marginBottom: '8px' }}
                  title={admissionLine.title || undefined}
                >
                  {admissionLine.title
                    ? <span style={{ textDecoration: 'underline dotted', textUnderlineOffset: '3px' }}>{admissionLine.line}</span>
                    : admissionLine.line}
                </div>
              )}
              <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginBottom: '8px' }}>
                价格区间（仅二手房）
                <span style={{ marginLeft: '6px' }}>
                  (签 {secondHandWithDealPrice} / 挂 {secondHandWithListingPrice})
                </span>
              </div>
              <div style={{ display: 'flex', gap: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <div style={{ width: '10px', height: '10px', borderRadius: '50%', background: '#3D9147' }} />
                  <span style={{ fontSize: '11px' }}>&lt;2万</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <div style={{ width: '10px', height: '10px', borderRadius: '50%', background: '#A8C03C' }} />
                  <span style={{ fontSize: '11px' }}>&lt;3万5</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <div style={{ width: '10px', height: '10px', borderRadius: '50%', background: '#E5B32C' }} />
                  <span style={{ fontSize: '11px' }}>3.5-5万</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <div style={{ width: '10px', height: '10px', borderRadius: '50%', background: '#E2711D' }} />
                  <span style={{ fontSize: '11px' }}>5-7万</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <div style={{ width: '10px', height: '10px', borderRadius: '50%', background: '#D64545' }} />
                  <span style={{ fontSize: '11px' }}>&gt;7万</span>
                </div>
              </div>
              {/* 新房用固定类别色, 不套价格色阶; 位置未核验时是空心标记 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '8px' }}>
                <span style={{
                  fontSize: '10px', fontWeight: 700, lineHeight: '14px', padding: '0 5px',
                  borderRadius: '999px', background: NEW_HOUSE_COLOR, color: '#fff',
                }}>新</span>
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>新房项目（固定色，不按价格着色）</span>
              </div>
              {/* F15: 法拍徽标图例行, 与地图角部圆点一一对应 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '8px' }}>
                <span className="auction-map-dot" style={{ position: 'static', flexShrink: 0 }} aria-hidden="true" />
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>历史法拍成交（定位点右上角角标）</span>
              </div>
              {marketCounts.unknown > 0 && (
                <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '4px' }}>
                  房源类型待核实 {marketCounts.unknown} 个（只在「全部」里出现）
                </div>
              )}
              </div>
            </details>

            {selectedCommunity && (isNewHouse(selectedCommunity) ? (
              // 新房: 走项目证据面板, 不展示二手价/租售收益/综合评分
              <NewHouseDetail
                key={selectedCommunity.community_id}
                community={selectedCommunity}
                priceMode={priceMode}
                onClose={() => {
                  setSelectedCommunity(null);
                  setNearbyAnchorId(null);
                }}
                onLocate={() => openPositionForCommunity(selectedCommunity.community_id)}
                poiContent={<CommunityPoiTiles community={selectedCommunity} />}
                nearbyOpen={nearbyAnchorId === selectedCommunity.community_id}
                nearbyCommunities={marketVisible}
                nearbyConditions={nearbyFilterSummary}
                onToggleNearby={() => toggleNearby(selectedCommunity.community_id)}
                onSelectNearby={community => {
                  setSelectedCommunity(community);
                  if (community.latitude && community.longitude) {
                    setMapFocus({ lng: community.longitude, lat: community.latitude, key: Date.now() });
                  }
                }}
              />
            ) : (
              <CommunityPopup
                key={selectedCommunity.community_id}
                community={selectedCommunity}
                auctionCount={auctionCounts[selectedCommunity.community_id]}
                auctionRefreshVersion={auctionRefreshVersion}
                onOpenPriceDetail={openPriceDetail}
                boundaryContent={boundaryPreviewOpen ? (
                  <BoundaryWorkflowPreview
                    view={boundaryView}
                    actions={boundaryActions}
                    onBack={() => setPreviewCommunityId(null)}
                    onLocate={() => openPositionForCommunity(selectedCommunity.community_id)}
                    showReferences={showReferenceBuildings}
                    onToggleReferences={visible => {
                      setReferenceVisibility({ communityId: selectedCommunity.community_id, visible });
                    }}
                  />
                ) : (
                  <BoundaryWorkflowSection
                    view={boundaryView}
                    actions={boundaryActions}
                    onPreview={openBoundaryPreview}
                  />
                )}
                onClose={() => setSelectedCommunity(null)}
              />
            ))}
          </>
        )}
      </div>
    </div>
  );
}

// 数据看板页面
type DashSortKey = 'total_score' | 'price' | 'name' | 'build_year' | 'property_fee' | 'parking_ratio' | 'subway';

// ———————————————————————————————————————————————————————————
// 弹窗内的可翻转评分卡片: 正面只显示分数, 翻到背面看具体指标明细
// ———————————————————————————————————————————————————————————
type ScoreCardKey = 'location' | 'amenity' | 'product' | 'market';

// 区位详情 (背面)
function SubwayDetail({ subway }: { subway: Community['nearest_subway'] }) {
  if (!subway) return <div className="score-detail-empty">无地铁站数据, 区位分无法计算</div>;
  const tier = subway.distance <= 400 ? '步行直达 (400m 内)'
    : subway.distance <= 800 ? '近距离 (800m 内)'
    : subway.distance <= 1500 ? '可达 (1.5km 内)'
    : '偏远 (>1.5km)';
  return (
    <div className="score-detail">
      <div className="score-detail-row">
        <span className="score-detail-label">最近地铁</span>
        <span className="score-detail-val">{subway.name}</span>
      </div>
      <div className="score-detail-row">
        <span className="score-detail-label">距离</span>
        <span className="score-detail-val">{subway.distance} m</span>
      </div>
      <div className="score-detail-row">
        <span className="score-detail-label">档位</span>
        <span className="score-detail-val">{tier}</span>
      </div>
    </div>
  );
}

// 配套详情 (背面): 5 类 POI 的数量 + 最近距离
const POI_LABELS_BACK: Record<POIType, string> = {
  subway: '地铁', school: '学校', hospital: '医院', mall: '商场', park: '公园', bus: '公交',
};
function AmenityDetail({ pois }: { pois: Partial<Record<POIType, Community['pois']>> }) {
  const types: POIType[] = ['subway', 'school', 'hospital', 'mall', 'park'];
  const rows = types.map(t => {
    const list = pois[t] || [];
    const nearest = list.length ? `近 ${list[0].distance} m` : '无';
    return { t, count: list.length, nearest };
  });
  const total = (Object.values(pois) as Community['pois'][]).reduce((s, l) => s + (l?.length || 0), 0);
  // 两列网格: 每格标签在上、数值在下, 6 项只占 3 行, 宽卡下无需滚动
  return (
    <div className="score-detail score-detail-grid2">
      {rows.map(r => (
        <div key={r.t} className="score-detail-cell">
          <span className="score-detail-label">{POI_LABELS_BACK[r.t]}</span>
          <span className="score-detail-val">{r.count} 所 · {r.nearest}</span>
        </div>
      ))}
      <div className="score-detail-cell score-detail-full">
        <span className="score-detail-label">合计</span>
        <span className="score-detail-val">{total} 个</span>
      </div>
    </div>
  );
}

// 产品详情 (背面): 楼龄/容积率/车位比/物业费/绿化率, 缺则不显示
function ProductDetail({ c }: { c: Community }) {
  const age = c.build_year ? new Date().getFullYear() - c.build_year : null;
  const rows: Array<{ k: string; v: string }> = [];
  if (age != null) rows.push({ k: '楼龄', v: `${age} 年 (${c.build_year} 建)` });
  if (c.parking_ratio != null) rows.push({ k: '车位比', v: `${c.parking_ratio} (车户比)` });
  if (c.property_fee != null) rows.push({ k: '物业费', v: `${c.property_fee} 元/㎡/月` });
  if (c.far_ratio != null) rows.push({ k: '容积率', v: `${c.far_ratio}` });
  if (c.greening_rate != null) rows.push({ k: '绿化率', v: `${c.greening_rate}%` });
  if (rows.length === 0) return <div className="score-detail-empty">产品数据缺失, 评分无法计算</div>;
  // 两列网格: 5 项占 3 行, 与配套卡同样的紧凑排布
  return (
    <div className="score-detail score-detail-grid2">
      {rows.map(r => (
        <div key={r.k} className="score-detail-cell">
          <span className="score-detail-label">{r.k}</span>
          <span className="score-detail-val">{r.v}</span>
        </div>
      ))}
    </div>
  );
}

// 市场详情 (背面): 签约套数 + 在售 + 价格 + 签/挂标记
function MarketDetail({ c }: { c: Community }) {
  // 套数走 counts 槽归一化 (兼容旧快照顶层字段), 不把旧套数标成本轮更新
  const counts = normalizePriceBlock(c.price).counts;
  const deal = counts.dealCount;
  const list = counts.listingCount;
  const isDealPrice = c.price.deal_avg_price != null;
  const price = c.price.deal_avg_price ?? c.price.listing_avg_price;
  return (
    <div className="score-detail">
      <div className="score-detail-row">
        <span className="score-detail-label">近30日签约</span>
        <span className="score-detail-val">{deal != null ? `${deal} 套` : '-'}</span>
      </div>
      <div className="score-detail-row">
        <span className="score-detail-label">在售套数</span>
        <span className="score-detail-val">{list != null ? `${list} 套` : '-'}</span>
      </div>
      <div className="score-detail-row">
        <span className="score-detail-label">价格口径</span>
        <span className="score-detail-val">{price != null ? `${price.toLocaleString()} 元/㎡ ${isDealPrice ? '签约' : '挂牌'}` : '无'}</span>
      </div>
    </div>
  );
}

// 翻转卡片组件: 正面只有分数, 背面是具体指标明细
// transition 期间 (0.6s) 锁定点击, 防止快速重复点击导致状态错位
function ScoreCard({
  label, icon, score, detail, flipped, onFlip,
}: {
  label: string; icon: string;
  score: number | null | undefined;
  detail: ReactNode;
  flipped: boolean;
  onFlip: () => void;
}) {
  const lockRef = useRef(false);
  const handleFlip = () => {
    if (lockRef.current) return;
    lockRef.current = true;
    onFlip();
    setTimeout(() => { lockRef.current = false; }, 650);
  };
  // 容器复用 .stat-cell 的视觉 (背景/边框/圆角), 在 2×2 score-grid 中占半宽
  // 内层 .score-card-face 绝对定位铺满, 翻转时保持视觉一致
  // F5: 翻卡是交互控件, 用 button + aria-pressed 让键盘 (Enter/Space) 与读屏都能到达
  const barPct = Math.max(0, Math.min(100, score ?? 0));
  return (
    <button type="button" className={`stat-cell score-card ${flipped ? 'flipped' : ''}`}
      onClick={handleFlip}
      aria-pressed={flipped}
      aria-label={`${label} ${score ?? '暂无'} 分，${flipped ? '翻回正面' : '查看明细'}`}
      title={flipped ? '点击翻回正面' : '点击查看明细'}>
      <div className="score-card-face score-card-front">
        <div className="score-card-head">
          <span className="score-card-icon">{icon}</span>
          <span className="score-card-label">{label}</span>
          <span className="score-card-score">{score ?? '—'}</span>
        </div>
        <div className="score-card-bar" aria-hidden="true">
          <div className="score-card-bar-fill" style={{ width: `${barPct}%` }} />
        </div>
        <div className="score-card-hint">{flipped ? '点击翻回正面' : '点击看明细'}</div>
      </div>
      <div className="score-card-face score-card-back" aria-hidden={!flipped}>
        <div className="score-card-back-label">{label} · 明细</div>
        {detail}
      </div>
    </button>
  );
}

// 顶部 header (Logo/搜索/价格数据/刷新), 地图页与看板共用同一份, 切 tab 时不重挂载。
// 刷新入口是 PriceRefreshControls (两个按钮 + 进度 + 终态统计), 状态由页面注入。
function AppHeader({
  searchQuery,
  onSearchChange,
  latestSnapshot,
  activeTab,
  refresh,
}: {
  searchQuery: string;
  onSearchChange: (v: string) => void;
  latestSnapshot: string;
  activeTab: AppTab;
  refresh: {
    job: RefreshJobView | null;
    eligible: number | null;
    missing: number | null;
    notice: string | null;
    onRefresh: (mode: 'all' | 'missing') => void;
    onStopRefresh: () => void;
  };
}) {
  // F4: 维护控件（刷新已收录/补齐价格）只在采集、定价相关页出现；决策页只保留一行价格数据状态
  const maintenanceCluster = activeTab === 'review' || activeTab === 'maintenance' || activeTab === 'dashboard' || activeTab === 'prices';
  // F1: 未采集的提示文案随页签变化——当前页没有「刷新」按钮时不指向右侧，
  // 而是指向有按钮的「小区数据维护」页，避免文案指向一个不存在的操作
  const snapshotTitle = latestSnapshot
    ? '价格数据的最近采集时间；「未采集」表示后端还没有价格快照'
    : maintenanceCluster
      ? '价格数据的最近采集时间；「未采集」表示后端还没有价格快照，先点右侧「刷新」拉取'
      : '价格数据的最近采集时间；「未采集」表示后端还没有价格快照，到「小区数据维护」页点「刷新」拉取';
  return (
    <><header className="housing-app-header" style={{
      minHeight: '64px',
      background: 'var(--bg-surface)',
      borderBottom: '1px solid var(--border)',
      display: 'flex',
      alignItems: 'center',
      padding: '0 20px',
      gap: '16px', flexWrap: 'wrap', paddingTop: '10px', paddingBottom: '10px',
    }}>
      {/* 站点首页在 basePath 之外，Next Link 会将 / 拼成 /map。 */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a href="/" className="back-home">← 返回首页</a>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <div style={{
          width: '32px', height: '32px',
          background: 'linear-gradient(135deg, var(--accent-warm), var(--accent-gold))',
          borderRadius: '8px',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: '18px',
        }}>🏠</div>
        <span style={{ fontSize: '18px', fontWeight: '700', fontFamily: 'var(--font-display)' }}>
          滨房地图
        </span>
      </div>

      {/* F9: 只靠 placeholder 命名读屏取不到, 补 aria-label；F1: 搜索作用域显式化——作用于地图查看/数据看板/二手房全览 */}
      <input
        type="text"
        className="search-input"
        aria-label="搜索小区名称（作用于地图查看、数据看板、二手房全览）"
        placeholder="搜索小区名称（地图/看板/全览）"
        value={searchQuery}
        onChange={e => onSearchChange(e.target.value)}
      />

      <div className="housing-header-actions" style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        {/* F13: 空值时「—」不知道是什么, 给说明; 有值时显示采集日期 */}
        <span style={{ fontSize: '12px', color: 'var(--text-muted)', position: 'relative', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          价格数据: {latestSnapshot || '未采集'}
          {/* F9: 悬停 title 的说明触屏与读屏都够不着, 换成与价格口径同款的可聚焦帮助 */}
          <details className="map-price-help">
            <summary aria-label="价格数据状态说明">?</summary>
            {/* F-A3: 顶部 header 里的提示向上弹会被视口顶边裁掉, 这里改为向下展开 */}
            <div className="map-price-tooltip header-tooltip">{snapshotTitle}</div>
          </details>
        </span>
        {/* F4: 价格维护按钮簇只在采集/定价相关页出现，决策页不再与品牌抢注意力 */}
        {maintenanceCluster && <PriceRefreshControls
          job={refresh.job}
          eligible={refresh.eligible}
          missing={refresh.missing}
          notice={refresh.notice}
          onRefresh={refresh.onRefresh}
          onStop={refresh.onStopRefresh}
        />}
      </div>
    </header>
    </>
  );
}

// 表头单元格: 带点击排序 + 方向箭头 (模块顶层组件, 排序态经 props 传入, 避免渲染期重建)
function Th({
  label, k, align, sortKey, sortOrder, onToggle,
}: {
  label: string;
  k?: DashSortKey;
  align?: 'right';
  sortKey: DashSortKey;
  sortOrder: 'asc' | 'desc';
  onToggle: (key: DashSortKey) => void;
}) {
  return (
    <th
      style={{ cursor: k ? 'pointer' : 'default', textAlign: align, userSelect: 'none' }}
      onClick={k ? () => onToggle(k) : undefined}
      title={k ? '点击排序' : undefined}
    >
      {label}
      {k && sortKey === k && <span style={{ marginLeft: '2px' }}>{sortOrder === 'desc' ? '↓' : '↑'}</span>}
    </th>
  );
}

// 数据看板页面 (导出供测试渲染校验筛选与统计口径)
export function DashboardPage({
  communities,
  onView,
  header,
  dataLoadedAt,
  searchQuery,
  onClearSearch,
  page, setPage,
  districtFilter = 'all', subdistrictFilter, onAreaChange,
  priceFilter, setPriceFilter,
  scoreFilter, setScoreFilter,
  marketFilter, setMarketFilter,
  sortKey, setSortKey,
  sortOrder, setSortOrder,
}: {
  communities: Community[];
  onView: (c: Community) => void;
  header?: ReactNode;
  /** R9: 主数据最近一次拉取成功时刻（看板全局「更新于」） */
  dataLoadedAt?: Date | null;
  searchQuery: string;
  onClearSearch: () => void;
  page: number; setPage: (v: number | ((p: number) => number)) => void;
  districtFilter: DistrictFilter;
  subdistrictFilter: string;
  onAreaChange: (district: DistrictFilter, street?: string) => void;
  priceFilter: string; setPriceFilter: (v: string) => void;
  scoreFilter: string; setScoreFilter: (v: string) => void;
  marketFilter: DashMarketFilter; setMarketFilter: (v: DashMarketFilter) => void;
  sortKey: DashSortKey; setSortKey: (v: DashSortKey | ((k: DashSortKey) => DashSortKey)) => void;
  sortOrder: 'asc' | 'desc'; setSortOrder: (v: 'asc' | 'desc' | ((o: 'asc' | 'desc') => 'asc' | 'desc')) => void;
}) {

  const pageSize = 50;

  const toggleSort = (key: DashSortKey) => {
    if (sortKey === key) {
      setSortOrder(o => (o === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortOrder(key === 'name' ? 'asc' : 'desc');
    }
    setPage(1);
  };

  // 排序取值: null(无数据)参与比较时永远沉底
  const sortValOf = (c: Community, key: DashSortKey): string | number | null => {
    switch (key) {
      case 'total_score': return c.score?.total_score ?? null;
      case 'price': return getDisplayPrice(c.price);
      case 'name': return c.community_name;
      case 'build_year': return c.build_year ?? null;
      case 'property_fee': return c.property_fee ?? null;
      case 'parking_ratio': return c.parking_ratio ?? null;
      case 'subway': return c.nearest_subway?.distance ?? null;
    }
  };

  // 应用筛选 (口径集中在 lib/dashboard-filter.ts, 与地图共用同一套房源类型判定)
  const filtered = filterDashboardCommunities(communities, {
    searchQuery,
    district: districtFilter,
    subdistrict: subdistrictFilter,
    priceRange: priceFilter as DashPriceRange,
    scoreRange: scoreFilter as DashScoreRange,
    market: marketFilter,
  }).sort((a, b) => {
    const aVal = sortValOf(a, sortKey);
    const bVal = sortValOf(b, sortKey);
    if (typeof aVal === 'string' || typeof bVal === 'string') {
      return sortOrder === 'desc'
        ? String(bVal).localeCompare(String(aVal))
        : String(aVal).localeCompare(String(bVal));
    }
    return compareNumericMissingLast(aVal, bVal, sortOrder);
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const paginated = filtered.slice((page - 1) * pageSize, page * pageSize);

  const latestSnapshot = communities.reduce((m, c) => (c.price.snapshot_date > m ? c.price.snapshot_date : m), '');

  // 均价/签约套数/有价小区是二手专属口径: 新房与待核实房源类型不参与, 否则会被误读成二手行情
  const stats = dashboardStats(filtered);
  // 当前筛选里没有二手房时, 二手专属指标显示「—」而不是 0, 免得被当成"成交为零"
  const hasSecondHand = stats.secondHand > 0;

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      {header}

      {/* 统计卡片: F3 拆成「规模 / 二手行情」两组, 每组 3 张, 不再 6 卡同屏;
          行情组只统计二手房, 组名直接标出, 免得「—」被当成缺数据 */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
        gap: '16px',
        padding: '20px',
        background: 'var(--bg-primary)',
      }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 }}>
          <div style={{ fontSize: '12px', fontWeight: '700', color: 'var(--text-muted)' }}>规模（当前筛选）</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '12px' }}>
            <div className="stat-card">
              <div className="stat-value">{stats.total}</div>
              <div className="stat-label">小区总数</div>
            </div>
            <div className="stat-card">
              <div className="stat-value">{stats.secondHand}</div>
              <div className="stat-label">其中二手房</div>
            </div>
            <div className="stat-card">
              <div className="stat-value">{stats.newHouse}</div>
              <div className="stat-label">其中新房项目</div>
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 }}>
          <div style={{ fontSize: '12px', fontWeight: '700', color: 'var(--text-muted)' }}>二手行情</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '12px' }}>
            <div className="stat-card">
              <div className="stat-value">{stats.avgPrice?.toLocaleString() ?? '—'}</div>
              <div className="stat-label">二手房均价 (元/㎡)</div>
            </div>
            <div className="stat-card">
              <div className="stat-value">{hasSecondHand ? stats.dealCount : '—'}</div>
              <div className="stat-label">二手房近30日签约 (套)</div>
            </div>
            <div className="stat-card">
              <div className="stat-value">{hasSecondHand ? stats.withPrice : '—'}</div>
              <div className="stat-label">二手房有价小区</div>
            </div>
          </div>
        </div>
      </div>

      {/* 筛选栏 */}
      {/* F3: 与收录审核同一模式——可见短标签 + select, 不再只靠隐藏 aria-label 与当前值自证 */}
      <div className="filter-bar">
        <label className="directory-filter-field"><span>房源类型</span>
          <select
            className="select-input"
            value={marketFilter}
            onChange={e => { setMarketFilter(e.target.value as DashMarketFilter); setPage(1); }}
          >
            {DASH_MARKET_FILTER_OPTIONS.map(option => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className="directory-filter-field"><span>区域</span>
          <select className="select-input" value={districtFilter} onChange={e => onAreaChange(e.target.value as DistrictFilter)}>
            {DISTRICTS.map(d => <option key={d} value={d}>{d === 'all' ? '全部' : d}</option>)}
          </select>
        </label>
        <AreaSelect district={districtFilter} value={subdistrictFilter} onChange={s => onAreaChange(districtFilter, s)} />
        {/* N8: 价格/评分是二次细化, 收进折叠组 */}
        <details className="filter-more">
          <summary>价格 / 评分{priceFilter || scoreFilter ? '（已筛选）' : ''}</summary>
          <label className="directory-filter-field"><span>价格区间</span>
            <select className="select-input" value={priceFilter} onChange={e => { setPriceFilter(e.target.value); setPage(1); }}>
              <option value="">全部</option>
              <option value="0-20000">2万以下</option>
              <option value="20000-35000">2-3.5万</option>
              <option value="35000-50000">3.5-5万</option>
              <option value="50000-999999">5万以上</option>
            </select>
          </label>
          <label className="directory-filter-field"><span>评分区间</span>
            <select className="select-input" value={scoreFilter} onChange={e => { setScoreFilter(e.target.value); setPage(1); }}>
              <option value="">全部</option>
              <option value="80-100">80分以上</option>
              <option value="60-80">60-80分</option>
              <option value="0-60">60分以下</option>
            </select>
          </label>
        </details>
      </div>

      {/* 数据表格 */}
      <div style={{ flex: 1, padding: '0 20px 20px', overflow: 'auto' }}>
        {/* F17: 六行密排段落压成加粗领词的要点, 口径不丢、一眼可扫 */}
        <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '0 2px 8px', lineHeight: 1.7 }}>
          {/* R9: 全局「更新于」——列表数据从后端拉取成功的时刻, 与价格快照日期互补 */}
          {dataLoadedAt && (
            <span title="本页数据从后端拉取成功的时刻（价格快照日期另在口径中说明）">
              {/* R10: 带日期消除跨午夜歧义 */}
          更新于 {dataLoadedAt.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} {dataLoadedAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}　
            </span>
          )}
          {/* N2: 无快照时不渲染空括号「（ 采集）」, 直接说未采集 */}
          <b>口径</b>{latestSnapshot ? `（数据截至 ${latestSnapshot} 采集）` : '（尚未采集）'}：<b>挂</b>＝挂牌均价（在售标价均值）；<b>签</b>＝签约均价（最近一个有成交的月均价，可能滞后）；近30日签约为滚动口径，0 套＝近30天无成交。
          <br /><b>统计范围</b>：均价、近30日签约、有价小区三项只统计二手房，新房与待核实不计入；选择价格区间时新房不参与匹配。
          <br /><b>房源类型</b>：按显式字段判定，待核实 {stats.unknown} 个只在「全部」里出现。
        </div>
        {filtered.length === 0 ? (
          <div style={{
            display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px',
            padding: '48px 0', color: 'var(--text-muted)', fontSize: '14px',
          }}>
            <div>{communities.length === 0 ? '暂无小区数据' : '没有符合筛选的小区'}</div>
            {/* F7: 空态不再指向同为空白的地图页，直接指向能启动采集的收录审核 */}
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
              {communities.length === 0
                ? '后台数据源还没有可展示的小区。到「小区收录审核」页启动「收录采集」，采集完成后再回看板看数据'
                : `${searchQuery ? `搜索「${searchQuery}」` : '当前筛选'} + 区域/街道/价格/评分组合下无结果`}
            </div>
            {(searchQuery || districtFilter !== 'all' || subdistrictFilter || priceFilter || scoreFilter || marketFilter !== 'all') && (
              <button className="btn btn-secondary" style={{ padding: '6px 16px', fontSize: '13px' }}
                onClick={() => {
                  // F8: 头部搜索也算筛选条件，清筛选时必须一并清掉
                  onClearSearch();
                  onAreaChange('all');
                  setPriceFilter('');
                  setScoreFilter('');
                  setMarketFilter('all');
                  setPage(1);
                }}>
                清空筛选
              </button>
            )}
          </div>
        ) : (
        <table className="data-table">
          <thead>
            <tr>
              <Th label="小区名" k="name" sortKey={sortKey} sortOrder={sortOrder} onToggle={toggleSort} />
              <th>街道 / 板块</th>
              <th>物业类型</th>
              <Th label="均价 (元/㎡)" k="price" sortKey={sortKey} sortOrder={sortOrder} onToggle={toggleSort} />
              <Th label="综合评分" k="total_score" sortKey={sortKey} sortOrder={sortOrder} onToggle={toggleSort} />
              <Th label="最近地铁" k="subway" sortKey={sortKey} sortOrder={sortOrder} onToggle={toggleSort} />
              <Th label="建成年代" k="build_year" sortKey={sortKey} sortOrder={sortOrder} onToggle={toggleSort} />
              <Th label="物业费" k="property_fee" sortKey={sortKey} sortOrder={sortOrder} onToggle={toggleSort} />
              <Th label="车位比" k="parking_ratio" sortKey={sortKey} sortOrder={sortOrder} onToggle={toggleSort} />
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {paginated.map(community => {
              // 双价行 (R2): 签约/挂牌各自成行, 签约行带所属月份、挂牌行带采集日
              const priceBlock = normalizePriceBlock(community.price);
              const priceLines = dualPriceLines(priceBlock);
              const score = community.score;
              // 新房行不展示二手均价: 那套价格口径不能挪到新房上
              const newHouseRow = isNewHouse(community);
              return (
                <tr key={community.community_id}>
                  <td style={{ fontWeight: '500' }}>
                    {community.community_name}
                    {newHouseRow && (
                      <span style={{
                        marginLeft: '4px', fontSize: '10px', fontWeight: 700, padding: '1px 5px',
                        borderRadius: '999px', background: NEW_HOUSE_COLOR, color: '#fff',
                      }}>新</span>
                    )}
                  </td>
                  <td>
                    <span className={`tag ${community.district === '萧山' ? 'tag-xiaoshan' : 'tag-subway'}`}>{areaLabel(community) || community.district}</span>
                  </td>
                  <td>
                    <span style={{ fontSize: '11px', padding: '2px 6px', borderRadius: '4px', background: 'var(--bg-primary)', color: 'var(--text-muted)' }}>{community.property_type || '-'}</span>
                  </td>
                  <td style={{ fontWeight: '600' }}
                    title={[
                      ...priceLines.map(line => line.title),
                      refreshStatusLine(priceBlock.refresh),
                    ].filter(Boolean).join('\n')}
                  >
                    {newHouseRow ? '—' : priceLines.map(line => (
                      <div key={line.tag} style={{ whiteSpace: 'nowrap', fontSize: '12px' }}>
                        <span className={`dash-price-tag ${line.tag === '签' ? 'dash-price-tag-deal' : ''}`}>{line.tag}</span>
                        {line.missing ? '—' : line.text}
                        {line.meta && <span className="dash-price-meta">{line.meta}</span>}
                        {line.stale && <span className="dash-price-stale" title="该口径价格超过 30 天未更新，可能已滞后于行情">!</span>}
                      </div>
                    ))}
                  </td>
                  <td>
                    <span style={{ color: 'var(--accent-gold)', fontWeight: '700' }}>{score?.total_score ?? '-'}</span>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>/100</span>
                    {/* F7: 评分副行改 4 段微型条形图, 一眼看出短板维度 */}
                    {/* F6: 副行 4 段微型条形图，条下 2 字标签（原 9px 单字需悬停才知是哪个维度） */}
                    <div style={{ display: 'flex', gap: '4px', marginTop: '4px' }}
                      title={`区位 ${score?.location_score ?? '—'} · 配套 ${score?.amenity_score ?? '—'} · 产品 ${score?.product_score ?? '—'} · 市场 ${score?.market_score ?? '—'}`}>
                      {([['区位', score?.location_score], ['配套', score?.amenity_score], ['产品', score?.product_score], ['市场', score?.market_score]] as [string, number | undefined][])
                        .map(([label, val]) => (
                          <div key={label} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '2px' }}>
                            <div style={{ width: '14px', height: '3px', borderRadius: '2px', background: 'var(--bg-primary)' }}>
                              <div style={{
                                width: `${Math.min(100, Math.max(0, val ?? 0))}%`,
                                height: '100%', borderRadius: '2px',
                                background: (val ?? 0) >= 80 ? '#3D9147' : (val ?? 0) >= 60 ? '#E5B32C' : '#D64545',
                              }} />
                            </div>
                            <span style={{ fontSize: '10px', color: 'var(--text-muted)', lineHeight: 1 }}>{label.slice(0, 2)}</span>
                          </div>
                        ))}
                    </div>
                  </td>
                  <td style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                    {community.nearest_subway
                      ? <>{community.nearest_subway.name} <span style={{ fontSize: '11px' }}>{community.nearest_subway.distance}m</span></>
                      : '-'}
                  </td>
                  <td style={{ color: 'var(--text-muted)' }}>{community.build_year ?? '-'}</td>
                  <td style={{ color: 'var(--text-muted)' }}>{community.property_fee != null ? `${community.property_fee}元` : '-'}</td>
                  <td style={{ color: 'var(--text-muted)' }}>{community.parking_ratio ?? '-'}</td>
                  <td>
                    <button className="btn btn-secondary" style={{ padding: '4px 12px', fontSize: '12px' }} onClick={() => onView(community)}>
                      查看
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        )}
      </div>

      {/* 分页 (F8): 显示结果总数 + 支持跳页, 大结果集不用一页页翻;
          F4: 0 行结果时整个分页隐藏, 不再露出可点的上一页/下一页 */}
      {filtered.length > 0 && <div className="pagination">
        <button disabled={page <= 1} onClick={() => setPage(p => p - 1)}>上一页</button>
        <span>第 {page} / {totalPages} 页 · 共 {filtered.length} 个</span>
        {totalPages > 2 && (
          <form
            style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
            onSubmit={e => {
              e.preventDefault();
              const raw = e.currentTarget.elements.namedItem('jump') as HTMLInputElement | null;
              const n = raw ? Math.max(1, Math.min(totalPages, Math.floor(Number(raw.value)) || 1)) : 1;
              setPage(n);
              if (raw) raw.value = '';
            }}
          >
            <label htmlFor="dash-page-jump" style={{ fontSize: '12px', color: 'var(--text-muted)' }}>跳至</label>
            <input
              id="dash-page-jump" name="jump" type="number" min={1} max={totalPages}
              placeholder={`1-${totalPages}`}
              style={{ width: '64px', padding: '4px 8px', fontSize: '13px', border: '1px solid var(--border)', borderRadius: '6px' }}
              aria-label="跳转页码"
            />
            <button type="submit" style={{ fontSize: '12px' }}>跳</button>
          </form>
        )}
        <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)}>下一页</button>
      </div>}
    </div>
  );
}
