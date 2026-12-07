"use client";

import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { Star50Strategy } from "../lib/types";

const ivStatus: Record<Star50Strategy["iv_state"], string> = {
  ready: "情绪温度计正常工作",
  missing: "隐波待采集，本层不生效",
  stale: "隐波日期落后，本层不生效",
  insufficient_history: "隐波历史样本不足，本层不生效",
};

function format(value: number | null, suffix = "", signed = false): string {
  if (value === null) return "—";
  const display = value.toLocaleString("zh-CN", {
    maximumFractionDigits: 2,
    signDisplay: signed ? "exceptZero" : "auto",
  });
  return display + suffix;
}

/** MA120 偏离的大白话判断 */
function baseZone(bias: number | null): { label: string; tone: "cheap" | "rich" | "flat" } {
  if (bias === null) return { label: "等待行情", tone: "flat" };
  if (bias <= -5) return { label: "便宜区 · 跌得多就多买", tone: "cheap" };
  if (bias >= 5) return { label: "偏贵区 · 涨高了就少买", tone: "rich" };
  return { label: "正常区 · 按基准买", tone: "flat" };
}

/** MA20 微调的大白话判断 */
function adjustNote(points: number | null): string {
  if (points === null) return "等待行情";
  if (points > 0) return `短期反弹，微调 +${points} 个百分点`;
  if (points < 0) return `短期回落，微调 ${points} 个百分点`;
  return "短期波动不大，不干预主档位";
}

export default function Star50StrategyCard({ reloadKey }: { reloadKey: number }) {
  const [data, setData] = useState<Star50Strategy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [waitedSec, setWaitedSec] = useState(0); // 隐波数据采集中已等待的秒数
  const [retryTick, setRetryTick] = useState(0); // 错误后手动重试

  useEffect(() => {
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load(attempt = 0) {
      try {
        const result = await api.star50Strategy(request.signal);
        if (request.signal.aborted) return;
        setData(result);
        setError(null);
        if (result.iv_state !== "ready" && attempt < 12) {
          timer = setTimeout(() => void load(attempt + 1), 10000);
        }
      } catch (err) {
        if (!request.signal.aborted) {
          // 原始 error 多为英文 fetch 报错，给用户可懂的中文兜底
          setError(
            err instanceof Error && /abort/i.test(err.message)
              ? "请求被中断"
              : "无法连接数据服务，请确认后端是否运行",
          );
        }
      }
    }
    setWaitedSec(0);
    void load();
    const tick = setInterval(() => setWaitedSec((s) => s + 1), 1000);
    return () => {
      request.abort();
      clearTimeout(timer);
      clearInterval(tick);
    };
  }, [reloadKey, retryTick]);

  if (error) {
    return (
      <div className="message error">
        定投策略加载失败：{error}
        <br />
        <button className="retry-btn" onClick={() => setRetryTick((t) => t + 1)}>
          重试
        </button>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="message">
        {waitedSec > 10
          ? `隐波数据采集中，已等待 ${Math.floor(waitedSec / 60)} 分 ${waitedSec % 60} 秒…`
          : "正在加载定投策略…"}
      </div>
    );
  }

  const zone = baseZone(data.ma120_bias_pct);
  const ivDegraded = data.iv_state !== "ready";
  const ivFired = data.iv_state === "ready" && data.boost < 1;

  return (
    <section className="status-card star50-strategy" aria-labelledby="star50-strategy-title">
      <header>
        <h2 id="star50-strategy-title">定投策略 · 这期投多少？</h2>
        <p>{data.as_of ? `信号日期 ${data.as_of}` : "等待已收盘行情"}</p>
      </header>

      {/* 最终结论 */}
      <div className={`star50-verdict${data.total_pct === null ? " is-waiting" : ""}`}>
        <span className="star50-verdict-label">当期扣款比例</span>
        <strong>{format(data.total_pct, "%")}</strong>
        <span className="star50-verdict-sub">
          {data.total_pct === null
            ? `等待完整日线${data.price_as_of ? ` · 行情 ${data.price_as_of}` : ""}`
            : `基准金额 × ${format(data.total_pct / 100)}`}
        </span>
      </div>

      <ol className="star50-layers">
        {/* 第一层：MA120 主档 */}
        <li className={`star50-layer tone-${zone.tone}`}>
          <div className="star50-layer-head">
            <span className="star50-layer-step">①</span>
            <span className="star50-layer-title">半年线定主档 · 现在便宜吗？</span>
            <span className={`star50-zone-badge zone-${zone.tone}`}>{zone.label}</span>
          </div>
          <p className="star50-layer-sentence">
            现价 <b>{format(data.close)}</b> vs 半年均价 <b>{format(data.ma120)}</b>
            ，{data.ma120_bias_pct === null
              ? "暂无数据"
              : data.ma120_bias_pct <= -5
                ? `低了 ${format(Math.abs(data.ma120_bias_pct), "%")}，跌得多就买得多`
                : data.ma120_bias_pct >= 5
                  ? `高了 ${format(data.ma120_bias_pct, "%")}，涨高了就少买`
                  : "基本持平，按基准买"}
          </p>
          <div className="star50-layer-numbers">
            <strong>{format(data.base_pct, "%")}</strong>
            <small>基础档位（偏离 {format(data.ma120_bias_pct, "%", true)}）</small>
          </div>
        </li>

        {/* 第二层：MA20 微调 */}
        <li className="star50-layer">
          <div className="star50-layer-head">
            <span className="star50-layer-step">②</span>
            <span className="star50-layer-title">月线做微调 · 最近有异动吗？</span>
          </div>
          <p className="star50-layer-sentence">
            现价 <b>{format(data.close)}</b> vs 月均价 <b>{format(data.ma20)}</b>
            ，{data.ma20_bias_pct === null ? "暂无数据" : `偏离 ${format(data.ma20_bias_pct, "%", true)}`}
          </p>
          <div className="star50-layer-numbers">
            <strong>{format(data.adjustment_points, " 个百分点", true)}</strong>
            <small>{adjustNote(data.adjustment_points)}</small>
          </div>
        </li>

        {/* 第三层：隐波刹车 */}
        <li className={`star50-layer${ivDegraded ? " is-degraded" : ""}${ivFired ? " is-fired" : ""}`}>
          <div className="star50-layer-head">
            <span className="star50-layer-step">③</span>
            <span className="star50-layer-title">情绪刹车 · 市场在疯抢吗？</span>
            {ivFired && <span className="star50-zone-badge zone-rich">已触发 · 砍到 ×0.7</span>}
            {ivDegraded && <span className="star50-zone-badge zone-flat">数据不可用 · 放行</span>}
          </div>
          <p className="star50-layer-sentence">
            {ivDegraded
              ? "期权数据过期或不足，本层不参与计算"
              : ivFired
                ? "情绪进入近一年最热 20%，主动降杠杆"
                : `情绪分位 ${format(data.iv_percentile, "%")}，未超过 80% 警戒线，不用刹车`}
          </p>
          <div className="star50-layer-numbers">
            <strong>
              {format(data.iv_percentile, "%")}
              <small> 分位 · ×{data.boost.toFixed(1)}</small>
            </strong>
            <small>
              隐波 {format(data.iv_pct, "%")}{data.iv_as_of && ` · ${data.iv_as_of}`} · 历史样本 {data.iv_samples}/{data.iv_expected_samples}
            </small>
          </div>
        </li>
      </ol>

      <p className="star50-footnote">
        三层相乘得出扣款比例：{format(data.base_pct, "%")} {data.adjustment_points ? ` ${data.adjustment_points > 0 ? "+" : ""}${data.adjustment_points}pp` : ""} × {data.boost.toFixed(1)} = {format(data.total_pct, "%")}
        {ivDegraded && ` · ${ivStatus[data.iv_state]}`}
      </p>
    </section>
  );
}
