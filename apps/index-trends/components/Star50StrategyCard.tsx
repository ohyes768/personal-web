"use client";

import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { Star50Strategy } from "../lib/types";

function format(value: number | null, digits = 2): string {
  if (value === null) return "—";
  return value.toLocaleString("zh-CN", { maximumFractionDigits: digits });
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

  const bias120 = data.ma120_bias_pct;
  const bias20 = data.ma20_bias_pct;
  const ivDegraded = data.iv_state !== "ready";
  // boost=1.3 的判定条件是 iv_percentile > 80（core/star50.py:86），卡片读数对齐到同一口径
  const ivFired = data.iv_state === "ready" && (data.iv_percentile ?? 0) > 80;
  // 日线不足 120 个交易日时后端整组 MA 返回 null（star50_service.py）：
  // 给状态行说明原因，而不是让用户对着三行「—」猜
  const maUnavailable = data.price_as_of === null;

  return (
    <section className="status-card star50-strategy" aria-labelledby="star50-strategy-title">
      <header>
        <h2 id="star50-strategy-title">定投策略</h2>
        <p>{data.as_of ? `信号日期 ${data.as_of}` : "等待已收盘行情"}</p>
      </header>

      {maUnavailable && (
        <div className="message">
          日线行情未入库：半年均价 / 月均价与档位暂不可用，等待「获取最新」补齐 120
          个交易日后自动计算。
        </div>
      )}

      <div className="star50-grid">
        {/* 卡1：比半年均价 */}
        <div className={`star50-card ${bias120 === null ? "" : bias120 <= -5 ? "is-cheap" : bias120 >= 5 ? "is-rich" : "is-flat"}`}>
          <span className="star50-card-title">vs 半年均价</span>
          <strong className="star50-card-value">
            {bias120 === null ? "—" : `${bias120 > 0 ? "+" : ""}${format(bias120, 1)}%`}
          </strong>
          <small className="star50-card-sub">
            现价 {format(data.close, 2)} / 均价 {format(data.ma120, 1)}
          </small>
        </div>

        {/* 卡2：比月均价 */}
        <div className={`star50-card ${bias20 === null ? "" : bias20 >= 3 ? "is-rich" : bias20 <= -3 ? "is-cheap" : "is-flat"}`}>
          <span className="star50-card-title">vs 月均价</span>
          <strong className="star50-card-value">
            {bias20 === null ? "—" : `${bias20 > 0 ? "+" : ""}${format(bias20, 1)}%`}
          </strong>
          <small className="star50-card-sub">
            现价 {format(data.close, 2)} / 均价 {format(data.ma20, 1)}
          </small>
        </div>

        {/* 卡3：市场情绪 */}
        <div className={`star50-card ${ivFired ? "is-rich" : data.iv_percentile === null ? "is-off" : "is-cheap"}`}>
          <span className="star50-card-title">市场情绪（年内分位）</span>
          <strong className="star50-card-value">
            {data.iv_percentile === null ? "—" : `${format(data.iv_percentile, 1)}%`}
          </strong>
          <small className="star50-card-sub">
            {ivFired
              ? "过热 · 年内分位超 80% · 加码 1.3×"
              : data.iv_percentile === null
                ? "数据缺失 · 忽略"
                : ivDegraded
                  ? `数据 ${data.iv_as_of} · 17:15 补采`
                  : `警戒线：分位 80% · 正常${data.iv_as_of ? ` · ${data.iv_as_of}` : ""}`}
          </small>
        </div>
      </div>

      {/* 三张输入卡合成出这一页真正的结论：本周建议扣多少 */}
      <div className="star50-total" role="status">
        {data.total_pct !== null ? (
          <>
            本周扣款比例：基础档 {format(data.base_pct, 0)}%
            {data.adjustment_points
              ? ` ${data.adjustment_points > 0 ? "+" : ""}${format(data.adjustment_points, 0)} 个百分点`
              : "（月均价未越界，不微调）"}
            {data.boost > 1 ? ` × 加码 ${data.boost.toFixed(1)}` : ""}
            <b> = {format(data.total_pct, 1)}%</b>
          </>
        ) : (
          <>本周扣款比例：<b>—</b> 日线行情未齐，补齐 120 个交易日后自动计算</>
        )}
      </div>

      <p className="star50-footnote">
        规则：比半年均价低于 20% 加到 160%、低于 10% 到 140%、高于 20% 降到 40%、高于 10% 到 70%，其余 100%；
        比月均价偏离超 ±10% 再微调 ±10 个百分点；年内隐波分位超 80% 全部 ×1.3。仅供跟踪，不构成买卖建议。
      </p>
    </section>
  );
}
