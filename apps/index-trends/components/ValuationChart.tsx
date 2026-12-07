"use client";

/** 估值合并图：指数点数一条线；PB/PE 分位不画线，悬浮按日期查表显示。
 *
 * 数据由父组件取齐后传入（价格 + 两条分位历史汇成一图）；本组件只管
 * 实例生命周期。契约与 TrendChart 一致：空数据不初始化、复用已有实例后
 * setOption(option, true)、卸载时 dispose。
 * 配置在 lib/valuationCombinedOptions.ts（纯函数，可离线测）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import * as echarts from "echarts/core";
import { LineChart } from "echarts/charts";
import {
  DataZoomComponent,
  GridComponent,
  MarkLineComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import { buildPercentileLookup, buildValuationCombinedOption } from "../lib/valuationCombinedOptions";
import type { PriceSeries, ValuationHistory } from "../lib/types";

echarts.use([
  LineChart,
  GridComponent,
  MarkLineComponent,
  TooltipComponent,
  DataZoomComponent,
  CanvasRenderer,
]);

interface Props {
  prices: PriceSeries;
  pbHistory: ValuationHistory;
  peHistory: ValuationHistory;
  /** 变化时重建图表内容（切换指数、手动刷新后重画）。 */
  reloadKey: number;
}

export default function ValuationChart({ prices, pbHistory, peHistory, reloadKey }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<ReturnType<typeof echarts.init> | null>(null);
  // 查表只在两条分位历史变化时重建，不跟随价格刷新抖动
  const lookup = useMemo(() => buildPercentileLookup(pbHistory, peHistory), [pbHistory, peHistory]);
  // 区间预设（与趋势图同口径）：全部 / 近3年 / 近1年，按 K 线数量截取末段
  const [preset, setPreset] = useState<"all" | "3y" | "1y" | null>(null);
  const applyingPreset = useRef(false);

  // 缩放预设写进 URL（?zoom=3y|1y），分享链接不丢视图；与页面「状态编码在 URL」一致
  const router = useRouter();
  const params = useSearchParams();
  const setZoomParam = useCallback(
    (key: "all" | "3y" | "1y" | null) => {
      const next = new URLSearchParams(params.toString());
      if (key && key !== "all") next.set("zoom", key);
      else next.delete("zoom");
      router.replace(`?${next.toString()}`, { scroll: false });
    },
    [params, router],
  );
  // datazoom 监听注册在长驻 effect 里，经 ref 调最新闭包，避免手动拖拽清参时用到旧 params
  const setZoomParamRef = useRef(setZoomParam);
  setZoomParamRef.current = setZoomParam;

  useEffect(() => {
    setPreset(null); // 数据重载后缩放回到全量，预设高亮随之清掉（与 TrendChart 一致）
    const host = hostRef.current;
    if (!host || prices.bars.length === 0) {
      chartRef.current?.dispose();
      chartRef.current = null;
      return;
    }
    const chart = chartRef.current ?? echarts.init(host);
    chartRef.current = chart;
    // 复用实例时先清掉旧的 datazoom 监听再注册，避免 effect 重跑导致监听累积
    chart.off("datazoom");
    // 用户手动拖 slider 时取消预设高亮并清掉 URL 参数
    chart.on("datazoom", () => {
      if (!applyingPreset.current) {
        setPreset(null);
        setZoomParamRef.current(null);
      }
    });
    chart.setOption(buildValuationCombinedOption(prices, lookup), true);
  }, [prices, lookup, reloadKey]);

  // 按 K 线数量截取末段（近 3 年 ≈ 156 根、近 1 年 ≈ 52 根），不足则回落到全部；
  // 与 TrendChart.applyPreset 同口径
  const applyPreset = (key: "all" | "3y" | "1y") => {
    const chart = chartRef.current;
    if (!chart) return;
    const n = prices.bars.length;
    const bars = key === "3y" ? 156 : key === "1y" ? 52 : 0;
    const span = Math.min(bars, n);
    const start = span === 0 ? 0 : Math.max(0, Math.round(((n - span) / n) * 100));
    applyingPreset.current = true;
    chart.dispatchAction({ type: "dataZoom", start, end: 100 });
    setPreset(key);
    setZoomParam(key);
    window.setTimeout(() => (applyingPreset.current = false), 0);
  };

  // 从 URL 恢复预设：主 effect 同步完成 init/setOption 后，下一个宏任务再 dispatch
  useEffect(() => {
    const z = params.get("zoom");
    if ((z !== "3y" && z !== "1y") || prices.bars.length === 0) return;
    const t = window.setTimeout(() => applyPreset(z), 0);
    return () => window.clearTimeout(t);
    // applyPreset 是稳定闭包（只依赖 chartRef/prices 的当前值）；params 变化本身
    // 就是本次调用的来源，不需要进依赖（否则点预设→改 URL→effect 重跑→重复 dispatch）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prices, lookup, reloadKey]);

  useEffect(() => {
    const onResize = () => chartRef.current?.resize();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      chartRef.current?.dispose();
      chartRef.current = null;
    };
  }, []);

  // 屏幕阅读器拿不到 canvas 内容：替代文本指向摘要行里的 PB/PE 分位读数
  const range =
    prices.bars.length > 0
      ? `${prices.bars[0].date} 至 ${prices.bars[prices.bars.length - 1].date}`
      : "";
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
        ref={hostRef}
        className="valuation-canvas"
        role="img"
        aria-label={`指数点数走势图（${range}），PB / PE 分位见上方摘要行`}
      />
    </div>
  );
}
