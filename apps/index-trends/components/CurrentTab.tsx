"use client";

/** 当前通道 Tab：近10年 / 成立以来模型切换 + 状态摘要 + 主图（含约 1 年趋势延伸）。 */
import { useEffect, useRef, useState } from "react";
import OccupancyPanel from "./OccupancyPanel";
import { useFocusTrap } from "./useFocusTrap";
import TrendChart from "./TrendChart";
import { api } from "../lib/api";
import {
  describeDataReason,
  KIND_LABELS,
  REGION_LABELS,
  type ChartData,
  type CurrentModelKind,
  type CurrentStatus,
  type ModelInfo,
} from "../lib/types";

export type CurrentModel = CurrentModelKind;

const MODEL_KINDS: CurrentModelKind[] = ["trailing_10y_weekly", "since_inception_weekly"];

interface CurrentTabProps {
  code: string;
  selected: CurrentModel;
  onSelect: (model: CurrentModel) => void;
  onGoHistory: () => void;
  reloadKey: number;
}

interface TabState {
  status: CurrentStatus | null;
  chart: ChartData | null;
  error: string | null;
  loading: boolean;
}

/** 摘要与图形必须来自同一份快照；版本不一致时重新取同一个模型，避免混画。 */
async function loadConsistent(code: string, model: CurrentModel): Promise<{
  status: CurrentStatus;
  chart: ChartData;
}> {
  let last: { status: CurrentStatus; chart: ChartData } | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const [status, chart] = await Promise.all([
      api.status(code, model),
      api.chart(code, `kind:${model}`, "current"),
    ]);
    last = { status, chart };
    const s = status.snapshot_id;
    const c = chart.snapshot_id;
    // 后端未提供 snapshot_id 时无法核对，按后端返回的单一版本使用
    if (!s || !c || s === c) return last;
  }
  throw new Error("数据版本不一致：摘要与图表来自不同快照，请重试");
}

export default function CurrentTab({
  code,
  selected,
  onSelect,
  onGoHistory,
  reloadKey,
}: CurrentTabProps) {
  const [state, setState] = useState<TabState>({
    status: null,
    chart: null,
    error: null,
    loading: true,
  });

  const [retryTick, setRetryTick] = useState(0); // 重试用：URL 不变时也强制重跑加载
  const [chartOpen, setChartOpen] = useState(false);
  const chartModalRef = useRef<HTMLDivElement | null>(null);
  // 弹框打开时初聚焦进面板、Tab 在面板内循环、关闭回卡片（键盘/读屏不失锚）
  useFocusTrap(chartOpen, chartModalRef);

  useEffect(() => {
    let cancelled = false;
    // 切换模型后清空旧摘要，全部数值重新取自所选模型，不混用缓存
    setState({ status: null, chart: null, error: null, loading: true });
    // chart 用 kind: 简写由后端解析为该模型最新版本
    loadConsistent(code, selected)
      .then(({ status, chart }) => {
        if (!cancelled) setState({ status, chart, error: null, loading: false });
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setState({
            status: null,
            chart: null,
            error: err instanceof Error ? err.message : "加载失败",
            loading: false,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [code, selected, retryTick, reloadKey]);

  const model: ModelInfo | null =
    state.chart?.model ?? state.status?.model ?? null;

  const dataState = state.status?.data_status?.state ?? "ok";
  const stale = dataState === "stale";

  useEffect(() => {
    if (!chartOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setChartOpen(false);
    };
    window.addEventListener("keydown", onKey);
    // 与历史回溯弹框行为一致：打开时锁 body 滚动，关闭恢复
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [chartOpen]);

  return (
    <section>
      <div className="channel-head">
          <span className="channel-title">① 当前通道</span>
          <div className="channel-head-actions">
          <button type="button" className="mini-btn" onClick={onGoHistory}>历史回溯</button>
          <div className="segmented" role="group" aria-label="当前模型选择">
            {MODEL_KINDS.map((kind) => (
              <button
                key={kind}
                aria-current={selected === kind}
                onClick={() => onSelect(kind)}
              >
                {KIND_LABELS[kind]}
              </button>
            ))}
          </div>
          </div>
      </div>

      {state.loading && <div className="chart-skeleton">正在加载当前通道…</div>}
      {state.error && (
        <div className="message error" role="alert" aria-live="assertive">
          加载失败：{state.error}
          <br />
          <button className="retry-btn" onClick={() => setRetryTick((t) => t + 1)}>
            重试
          </button>
        </div>
      )}

      {state.status && !state.status.available && (
        <div className="empty">
          模型尚未就绪（{state.status.reason === "model_not_ready" ? "还没有可用的通道模型，等待首次数据刷新" : "暂无周线数据"}）。
          <br />
          服务首次启动后需要一次数据刷新。
        </div>
      )}

      {state.status?.available && model && (
        <>
          {(stale || dataState === "error") && (
            <div className="message" role="status" aria-live="polite">
              {stale ? (
                // 状态细节（截至哪周、期望哪周）由上方数据状态条承担，这里只留行动
                <>数据可能过期（缓存仍可读）。请先执行「获取最新」。</>
              ) : (
                <>
                  数据异常
                  {state.status.data_status?.reason
                    ? `：${describeDataReason(state.status.data_status.reason)}`
                    : ""}
                  。以下数值来自最近一次成功快照，可能不是最新交易周。
                </>
              )}
            </div>
          )}

          <div className="status-card channel-card" onClick={() => setChartOpen(true)} role="button" tabIndex={0}
               onKeyDown={(e) => {
                 // ARIA button 约定：Enter 与 Space 都要触发（Space 需 preventDefault 防滚动）
                 if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setChartOpen(true); }
               }}>
            <div className="close-line">
              <small className="metric-label">最近收盘</small>
              <b>{state.status.close?.toFixed(2)}</b>
              <small>收盘日 {state.status.price_as_of}</small>
              {state.status.projection_week &&
                model.data_cutoff_week &&
                state.status.projection_week > model.data_cutoff_week && (
                  <small>该周进行中，不参与拟合</small>
                )}
            </div>
            <div className="position-line">
              <small className="metric-label" title="通道位置 = (收盘 − 下轨) ÷ (上轨 − 下轨) × 100；区域阈值 25/75 仅为阅读分层">
                通道位置
              </small>
              <b>{state.status.position_pct?.toFixed(1)}%</b>
              <span className={`region-badge region-${state.status.region}`}>
                {REGION_LABELS[state.status.region ?? "middle"]}
              </span>
            </div>
            <div className="tracks-line">
              上轨 {state.status.upper?.toFixed(0)} / 中线 {state.status.mid?.toFixed(0)} / 下轨{" "}
              {state.status.lower?.toFixed(0)}
              <br />
              投影周 {state.status.projection_week}
            </div>
            <div className="model-line">
              模型：{KIND_LABELS[selected]}（{model.fit_start} – {model.fit_end}，{model.sample_count}
              个交易周）
              <br />
              数据截至 {model.data_cutoff_week}
            </div>
            <div className="channel-card-hint">点击卡片查看通道图（含约 1 年趋势延伸）→</div>
          </div>

          {chartOpen && state.chart && (
            <div className="modal-backdrop" onClick={() => setChartOpen(false)} role="presentation">
              <div className="modal-panel" ref={chartModalRef} role="dialog" aria-modal="true" aria-label="当前通道图"
                   tabIndex={-1} onClick={(e) => e.stopPropagation()}>
                <header className="modal-head">
                  <h2>当前通道 · {KIND_LABELS[selected]}</h2>
                  <button type="button" className="modal-close" onClick={() => setChartOpen(false)} aria-label="关闭">✕</button>
                </header>
                <div className="modal-body">
                  <div className="chart-card">
                    <TrendChart data={state.chart} chartId={`current-${selected}`} />
                    <OccupancyPanel data={state.chart} />
                    <div className="range-note">
                      <span>
                        拟合区间 {state.chart.model.fit_start} – {state.chart.model.fit_end}
                      </span>
                      <span>拟合截止 {state.chart.fit_boundary_week}</span>
                      {state.chart.extend_note && <span>{state.chart.extend_note}</span>}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="weekly-hint">
            📬 每周五 19:00（北京时间）推送一次通道位置摘要，简报模型为独立持久化配置，
            与本页临时切换互不影响；图中虚线延伸约 1 年，仅为趋势参考，不是目标价。
          </div>

          <div className="notes">
            <div className="note-item">
              「近10年」= 最近 10 个自然年内的完整交易周（样本数按实际有交易周计）；
              「成立以来」= 2005-04 至最近完整交易周。新的完整交易周结束后模型自动重算出新版本，
              同一周内价格波动不改变模型；进行中的周只展示，不参与拟合。
            </div>
            <div className="note-item">
              通道位置 = (收盘 − 下轨) ÷ (上轨 − 下轨) × 100。区域阈值 25/75
              仅为阅读分层，<span className="emphasis">不是买卖阈值</span>；
              「低位」不等于低估，上轨突破也不等于应当卖出。
            </div>
          </div>
        </>
      )}
    </section>
  );
}
