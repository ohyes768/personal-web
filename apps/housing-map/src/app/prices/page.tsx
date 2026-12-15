import type { Metadata } from 'next';
import PriceDetailPage from '@/components/community/PriceDetailPage';

export const metadata: Metadata = {
  title: '小区价格详情 - 滨房地图',
  description: '小区签约均价月度走势与法拍成交记录，价格依据与来源说明',
};

// 静态导出下的固定入口：小区与来源走查询参数（/map/prices?community=…&source=…），
// 这样 Next 的 output:'export' 只需产出这一个页面，任意小区都能直接访问和刷新。
export default function Page() {
  return <PriceDetailPage />;
}
