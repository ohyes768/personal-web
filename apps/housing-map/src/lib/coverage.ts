import { BINJIANG_BOUNDARY, XIAOSHAN_BORDER_BOUNDARIES } from './binjiang-boundary';
import type { Community } from './types';

export const DISTRICTS = ['all', '滨江', '萧山'] as const;
export type DistrictFilter = typeof DISTRICTS[number];
export const AREA_OPTIONS = {
  滨江: ['浦沿', '长河', '西兴', '滨盛'],
  萧山: Object.keys(XIAOSHAN_BORDER_BOUNDARIES),
};

// 滨江沿用房产板块，萧山只认后端按坐标判定的街道，不能用来源板块代替行政街道。
export function areaLabel(c: Community): string {
  return c.district === '萧山' ? c.coverage_street || '' : c.subdistrict;
}

export function matchesArea(c: Community, district: DistrictFilter, street: string): boolean {
  return (district === 'all' || c.district === district) && (!street || areaLabel(c) === street);
}

// 用完整围栏定位，避免搜索、小区价格或房源类型变化时反复重置地图。
// 滨江板块没有行政围栏，用该板块在名录中的全部点位估算视野。
export function areaBounds(district: DistrictFilter, street: string, communities: Community[]) {
  let points: [number, number][];
  if (street && AREA_OPTIONS.萧山.includes(street)) {
    points = XIAOSHAN_BORDER_BOUNDARIES[street];
  } else if (street) {
    points = communities.filter(c => matchesArea(c, '滨江', street) && c.longitude && c.latitude)
      .map(c => [c.longitude, c.latitude]);
    if (!points.length) points = BINJIANG_BOUNDARY;
  } else if (district === '滨江') {
    points = BINJIANG_BOUNDARY;
  } else {
    points = Object.values(XIAOSHAN_BORDER_BOUNDARIES).flat();
    if (district === 'all') points.push(...BINJIANG_BOUNDARY);
  }
  const lngs = points.map(([lng]) => lng);
  const lats = points.map(([, lat]) => lat);
  // 单个点周围也保留街区尺度的上下文。
  return {
    west: Math.min(...lngs) - 0.003, east: Math.max(...lngs) + 0.003,
    south: Math.min(...lats) - 0.003, north: Math.max(...lats) + 0.003,
  };
}
