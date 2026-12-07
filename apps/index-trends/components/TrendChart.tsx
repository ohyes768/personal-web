"use client";

/** 周K + 线性回归通道图（ECharts 按需注册）。
 *
 * 契约（index-trends-echarts spec）：
 * - 空数据不初始化 ECharts 实例；
 * - 隐藏容器（宽高为 0）不初始化，复用已有实例后 setOption(option, true)；
 * - ResizeObserver 处理容器尺寸变化，卸载时 dispose；
 * - dataZoom 与图例开关只改画面，本组件无任何重拟合逻辑（不触发拟合 API）。
 *
 * 配置本身在 lib/chartOptions.ts（纯函数，可离线测），这里只负责实例生命周期。
 */
import { useEffect, useRef, useState } from "react";
import * as echarts from "echarts/core";
import { CandlestickChart, LineChart } from "echarts/charts";
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import { buildChartOption } from "../lib/chartOptions";
import type { ChartData } from "../lib/types";

echarts.use([
  CandlestickChart,
  LineChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkLineComponent,
  MarkAreaComponent,
  CanvasRenderer,
]);

interface TrendChartProps {
  data: ChartData;
  chartId: string;
}

export default function TrendChart({ data, chartId }: TrendChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const applyingPreset = useRef(false);
  // 区间预设：键盘/读屏用户不拖 slider 也能缩放（滚轮已按 F13 关闭）
  const [preset, setPreset] = useState<"all" | "3y" | "1y" | null>(null);

  useEffect(() => {
    setPreset(null);
    const el = containerRef.current;
    if (!el || data.bars.length === 0) return; // 空数据不初始化

    const render = () => {
      if (el.clientWidth === 0 || el.clientHeight === 0) return; // 隐藏容器不初始化
      const existing = echarts.getInstanceByDom(el);
      if (existing) {
        existing.resize();
        chartRef.current = existing;
        return;
      }
      const chart = echarts.init(el);
      chartRef.current = chart;
      // 用户手动拖 slider 时取消预设高亮
      chart.on("datazoom", () => {
        if (!applyingPreset.current) setPreset(null);
      });
      chart.setOption(buildChartOption(data), true);
    };

    render();
    // 隐藏 Tab 变为可见时宽度从 0 变正，这里才真正 init；已有实例只 resize，
    // 避免 setOption 把用户的 dataZoom 缩放与图例开关重置掉。
    const observer = new ResizeObserver(() => render());
    observer.observe(el);
    return () => {
      observer.disconnect();
      echarts.getInstanceByDom(el)?.dispose();
      chartRef.current = null;
    };
  }, [data, chartId]);

  // 按交易周数截取末段（近 3 年 ≈ 156 周、近 1 年 ≈ 52 周），不足则回落到全部
  const applyPreset = (key: "all" | "3y" | "1y") => {
    const chart = chartRef.current;
    if (!chart) return;
    const n = data.bars.length;
    const weeks = key === "3y" ? 156 : key === "1y" ? 52 : 0;
    const span = Math.min(weeks, n);
    const start = span === 0 ? 0 : Math.max(0, Math.round(((n - span) / n) * 100));
    applyingPreset.current = true;
    chart.dispatchAction({ type: "dataZoom", start, end: 100 });
    setPreset(key);
    window.setTimeout(() => (applyingPreset.current = false), 0);
  };

  if (data.bars.length === 0) {
    return <div className="empty">暂无可用行情数据</div>;
  }
  // 屏幕阅读器拿不到 canvas 内容，给替代文本：周K + 通道 + 拟合区间
  // 外层单个 .chart-main：保持 .chart-card 两列网格（图 | 线以下停留）的单元数不变
  return (
    <div className="chart-main">
      <div className="zoom-presets" role="group" aria-label="区间缩放">
        <button type="button" aria-pressed={preset === "all"} onClick={() => applyPreset("all")}>
          全部
        </button>
        <button type="button" aria-pressed={preset === "3y"} onClick={() => applyPreset("3y")}>
          近3年
        </button>
        <button type="button" aria-pressed={preset === "1y"} onClick={() => applyPreset("1y")}>
          近1年
        </button>
      </div>
      <div
        ref={containerRef}
        className="chart-box"
        role="img"
        aria-label={`周K线与线性回归通道图，拟合区间 ${data.model.fit_start} 至 ${data.model.fit_end}`}
      />
    </div>
  );
}
