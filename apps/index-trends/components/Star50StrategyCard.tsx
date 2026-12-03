"use client";

import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { Star50Strategy } from "../lib/types";

const ivStatus: Record<Star50Strategy["iv_state"], string> = {
  ready: "近一年分位超过 80% 时加码",
  missing: "隐波待采集，按均线档位",
  stale: "隐波日期落后，按均线档位",
  insufficient_history: "隐波历史样本不足，按均线档位",
};

function format(value: number | null, suffix = "", signed = false): string {
  if (value === null) return "—";
  const display = value.toLocaleString("zh-CN", {
    maximumFractionDigits: 2,
    signDisplay: signed ? "exceptZero" : "auto",
  });
  return display + suffix;
}

export default function Star50StrategyCard({ reloadKey }: { reloadKey: number }) {
  const [data, setData] = useState<Star50Strategy | null>(null);
  const [error, setError] = useState<string | null>(null);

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
          setError(err instanceof Error ? err.message : "加载失败");
        }
      }
    }
    void load();
    return () => {
      request.abort();
      clearTimeout(timer);
    };
  }, [reloadKey]);

  if (error) return <div className="message error">定投策略加载失败，{error}</div>;
  if (!data) return <div className="message">正在加载定投策略…</div>;

  return (
    <section className="status-card star50-strategy" aria-labelledby="star50-strategy-title">
      <header>
        <h2 id="star50-strategy-title">定投策略</h2>
        <p>{data.as_of ? `信号日期 ${data.as_of}` : "等待已收盘行情"}</p>
      </header>
      <dl className="star50-strategy-metrics">
        <div>
          <dt>当期扣款比例</dt>
          <dd>{format(data.total_pct, "%")}</dd>
          <small>{data.total_pct === null
            ? `等待完整日线${data.price_as_of ? ` · 行情 ${data.price_as_of}` : ""}`
            : `基准金额 × ${format(data.total_pct / 100)}`}</small>
        </div>
        <div>
          <dt>MA120 · 基础档位</dt>
          <dd>{format(data.base_pct, "%")}</dd>
          <small>均线 {format(data.ma120)} · 偏离 {format(data.ma120_bias_pct, "%", true)}</small>
        </div>
        <div>
          <dt>MA20 · 短期微调</dt>
          <dd>{format(data.adjustment_points, " 个百分点", true)}</dd>
          <small>均线 {format(data.ma20)} · 偏离 {format(data.ma20_bias_pct, "%", true)}</small>
        </div>
        <div>
          <dt>588000 · 30 天平值隐波</dt>
          <dd>{format(data.iv_percentile, "%")}<small> 分位 · 加码 ×{data.boost.toFixed(1)}</small></dd>
          <small>隐波 {format(data.iv_pct, "%")}{data.iv_as_of && ` · ${data.iv_as_of}`}</small>
        </div>
      </dl>
      <p>{ivStatus[data.iv_state]} · 历史样本 {data.iv_samples}/{data.iv_expected_samples}</p>
    </section>
  );
}
