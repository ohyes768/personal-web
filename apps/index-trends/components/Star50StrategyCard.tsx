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
  const ivFired = data.iv_state === "ready" && data.boost < 1;

  return (
    <section className="status-card star50-strategy" aria-labelledby="star50-strategy-title">
      <header>
        <h2 id="star50-strategy-title">定投策略</h2>
        <p>{data.as_of ? `信号日期 ${data.as_of}` : "等待已收盘行情"}</p>
      </header>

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
        <div className={`star50-card ${ivFired ? "is-rich" : !data.iv_pct ? "is-off" : "is-cheap"}`}>
          <span className="star50-card-title">市场情绪</span>
          <strong className="star50-card-value">
            {data.iv_pct === null ? "—" : `${format(data.iv_pct, 1)}%`}
          </strong>
          <small className="star50-card-sub">
            {ivFired
              ? "过热 · 减半投"
              : data.iv_pct === null
                ? "数据缺失 · 忽略"
                : ivDegraded
                  ? `数据 ${data.iv_as_of} · 17:15 补采`
                  : `警戒线 80% · 正常${data.iv_as_of ? ` · ${data.iv_as_of}` : ""}`}
          </small>
        </div>
      </div>
    </section>
  );
}
