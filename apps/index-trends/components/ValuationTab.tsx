"use client";

/** 估值页：指数点数走势 + 悬浮查 PB/PE 分位（不画分位走势）。
 *
 * 纯估值指数（创业板50）与通道指数共用这个视图；通道指数另有通道图，
 * 这里不画通道位置——价格是行情，分位是估值，通道是另一层拟合。
 * PB / PE 各成一组读数，10年/5年两个分位并列对照；悬浮时按日期就近查表。
 */
import { useEffect, useState } from "react";
import ValuationChart from "./ValuationChart";
import { api } from "../lib/api";
import { buildPercentileLookup, deriveRoe } from "../lib/valuationCombinedOptions";
import {
  type Valuation,
  type ValuationMetric,
  type ValuationMetricSnapshot,
  type ValuationWindow,
} from "../lib/types";
import type { PriceSeries, ValuationHistory } from "../lib/types";

interface Props {
  code: string;
  reloadKey: number;
  /** 该指数也有周线通道：文案区分两套口径并列。 */
  hasChannel?: boolean;
}

/** 旧后端只给顶层 PE 平铺字段时按 PE 降级（与退役的 ValuationBlock 同规则）。 */
function metricSnapshot(
  valuation: Valuation | null,
  metric: ValuationMetric,
  window: ValuationWindow = "y10",
): ValuationMetricSnapshot | null {
  if (!valuation) return null;
  const explicit = valuation.metrics?.[metric];
  if (explicit) {
    if (window === "y10") return explicit;
    return explicit.windows?.[window] ?? null;
  }
  if (metric !== "pe_ttm_mcw" || window !== "y10") return null;
  return {
    state: valuation.state,
    reason: valuation.reason,
    metric,
    source: valuation.source,
    window: valuation.window,
    target_date: valuation.target_date,
    as_of: valuation.as_of,
    value: valuation.value ?? valuation.pe_ttm,
    percentile_pct: valuation.percentile_pct,
    captured_at: valuation.captured_at,
  };
}

/** 摘要行里一个指标的读数组：指标值/数据日期只出现一次，两个窗口的分位并列对照。 */
function MetricReadout({
  label,
  y10,
  y5,
}: {
  label: string;
  y10: ValuationMetricSnapshot | null;
  y5: ValuationMetricSnapshot | null;
}) {
  const pct = (s: ValuationMetricSnapshot | null) =>
    typeof s?.percentile_pct === "number" ? `${s.percentile_pct.toFixed(1)}%` : "—";
  const value = y10?.value;
  // 完整 YYYY-MM-DD：估值数据滞后，跨年时 MM-DD 会被误读成今年
  const asOf = y10?.as_of ?? y5?.as_of ?? "无数据";
  return (
    <span className="valuation-metric">
      <small className="valuation-metric-name">{label}</small>
      <span className="valuation-window-pair">
        <span className="valuation-window-cell">
          <small>10年</small>
          <b>{pct(y10)}</b>
        </span>
        <span className="valuation-window-cell">
          <small>5年</small>
          <b>{pct(y5)}</b>
        </span>
      </span>
      <small className="valuation-metric-sub">
        {typeof value === "number" ? value.toFixed(2) : "—"} · {asOf}
      </small>
    </span>
  );
}

/** 摘要行里的 ROE 读数：由 PB/PE（同口径总市值加权）推导，无分位。 */
function RoeReadout({
  pbSnapshot,
  peSnapshot,
}: {
  pbSnapshot: ValuationMetricSnapshot | null;
  peSnapshot: ValuationMetricSnapshot | null;
}) {
  const pb = pbSnapshot?.value;
  const pe = peSnapshot?.value;
  const roe =
    typeof pb === "number" && typeof pe === "number" ? deriveRoe(pb, pe) : null;
  const asOf =
    pbSnapshot?.as_of && peSnapshot?.as_of
      ? pbSnapshot.as_of <= peSnapshot.as_of
        ? pbSnapshot.as_of
        : peSnapshot.as_of
      : (pbSnapshot?.as_of ?? peSnapshot?.as_of ?? null);
  return (
    <span className="valuation-metric">
      <small className="valuation-metric-name">ROE</small>
      <b>{typeof roe === "number" ? `${roe.toFixed(2)}%` : "—"}</b>
      <small className="valuation-metric-sub">
        PB/PE 推导{asOf ? ` · ${asOf}` : ""}
      </small>
    </span>
  );
}

export default function ValuationTab({ code, reloadKey, hasChannel = false }: Props) {
  const [valuation, setValuation] = useState<Valuation | null>(null);
  const [prices, setPrices] = useState<PriceSeries | null>(null);
  const [histories, setHistories] = useState<Partial<Record<ValuationMetric, ValuationHistory>>>({});
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.valuation(code),
      api.prices(code, 520), // 约 10 年周收盘，与分位历史的 10 年窗口对齐
      api.valuationHistory(code, "pb_mcw"),
      api.valuationHistory(code, "pe_ttm_mcw"),
    ])
      .then(([v, p, pb, pe]) => {
        if (cancelled) return;
        setValuation(v);
        setPrices(p);
        setHistories({ pb_mcw: pb, pe_ttm_mcw: pe });
        setError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "加载失败");
      });
    return () => {
      cancelled = true;
    };
  }, [code, hasChannel, reloadKey, retryTick]);

  const pbHistory = histories.pb_mcw ?? null;
  const peHistory = histories.pe_ttm_mcw ?? null;
  const pbSnapshot = metricSnapshot(valuation, "pb_mcw");
  const peSnapshot = metricSnapshot(valuation, "pe_ttm_mcw");
  const pbSnapshot5y = metricSnapshot(valuation, "pb_mcw", "y5");
  const peSnapshot5y = metricSnapshot(valuation, "pe_ttm_mcw", "y5");
  const priceRange =
    prices && prices.bars.length > 0
      ? `${prices.bars[0].date} – ${prices.bars[prices.bars.length - 1].date}`
      : null;
  const lookup = pbHistory && peHistory ? buildPercentileLookup(pbHistory, peHistory) : null;
  const pctRange = lookup?.range() ?? null;

  return (
    <section>
      {!valuation && !error && <div className="chart-skeleton">正在加载估值数据…</div>}
      {error && (
        <div className="message error">
          加载失败：{error}
          <br />
          <button className="retry-btn" onClick={() => setRetryTick((t) => t + 1)}>
            重试
          </button>
        </div>
      )}

      {prices && (
        <div className="chart-card valuation-combined">
          <div className="close-line">
            {!hasChannel && (
              <span className="valuation-metric">
                <small className="metric-label">最近收盘</small>
                <b>{prices.close?.toFixed(2) ?? "—"}</b>
                <small>{prices.price_as_of ?? "—"}</small>
              </span>
            )}
            <MetricReadout label="PB" y10={pbSnapshot} y5={pbSnapshot5y} />
            <MetricReadout label="PE" y10={peSnapshot} y5={peSnapshot5y} />
            <RoeReadout pbSnapshot={pbSnapshot} peSnapshot={peSnapshot} />
          </div>

          {prices.bars.length > 0 && pbHistory && peHistory ? (
            <>
              <ValuationChart
                prices={prices}
                pbHistory={pbHistory}
                peHistory={peHistory}
                reloadKey={reloadKey + retryTick}
              />
              {/* token 未配置时价格图照常显示，但 PB/PE 读数全为「—」——必须给出处置说明 */}
              {valuation?.state === "disabled" && valuation.reason === "token_not_configured" && (
                <div className="valuation-muted">
                  估值分位未启用：理杏仁 token 未配置（在 backend/index-trends/.env.local
                  配置后重启后端）。价格走势不受影响，PB / PE / ROE 读数待 token 配齐后出现。
                </div>
              )}
            </>
          ) : (
            <div className="valuation-muted">
              {valuation?.state === "disabled" && valuation.reason === "token_not_configured"
                ? "估值分位未启用：理杏仁 token 未配置（在 backend/index-trends/.env.local 配置后重启后端）。"
                : valuation?.state === "empty"
                  ? "暂无估值历史：等待理杏仁首次抓取。可点击右上角「获取最新」触发刷新。"
                  : "暂无估值历史：等待理杏仁首次抓取。"}
            </div>
          )}

          <div className="range-note">
            <span>点数 {priceRange ?? "—"}</span>
            <span>分位 {pctRange ? `${pctRange[0]} – ${pctRange[1]}` : "—"}</span>
            <span>{hasChannel ? "悬浮看每个点位的 PB / PE 分位" : "不拟合回归通道"}</span>
          </div>
        </div>
      )}

      <div className="notes">
        <div className="note-item">
          图上只画指数点数（行情）；鼠标悬浮任意点位，会显示该日就近的 PB / PE
          分位与 ROE——分位是相对自身历史估值的贵贱，不画走势，避免把两条线的起伏
          误读成因果。
          {hasChannel ? "价格走势与通道位置是两回事：通道位置还要叠加拟合出的轨道。" : "该指数不拟合回归通道，所以没有通道位置、轨道与趋势延伸。"}
        </div>
        <div className="note-item">
          PB / PE-TTM 分位来自理杏仁（总市值加权），是
          <span className="emphasis">独立的估值口径</span>，分 10 年与 5 年两个窗口：
          10 年看长周期位置，5 年看近段位置。口径以 PB 为主：
          创业板盈利波动大，PE 的分母不稳；PE 用来交叉验证。悬浮查表读的是 10 年窗口。
        </div>
        <div className="note-item">
          ROE 由 PB / PE-TTM 推导（两者同为总市值加权，相除即净资产收益率
          TTM），理杏仁指数接口不直接提供该指标。PE 为负（成分股整体亏损）时
          ROE 无意义，显示为 —；ROE 没有分位读数。
        </div>
      </div>
    </section>
  );
}
