"use client";

/** 宽基趋势观察主页面：一排指数 pill，内容区按指数给唯一视图。
 *
 * 沪深300：当前通道 + 估值分位 合并成一页；历史回溯是独立按钮，弹框展示（?history=1 直达）。
 * 创业板50：估值分位；科创50：定投策略 + 估值。
 * 指数、窗口、模型都编码在 URL 查询参数（index/window/model/history），
 * 刷新和返回不换图；图表懒加载由各组件自己负责。
 */
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import CurrentTab, { type CurrentModel } from "../components/CurrentTab";
import HistoryModal from "../components/HistoryModal";
import Star50StrategyCard from "../components/Star50StrategyCard";
import ValuationTab from "../components/ValuationTab";
import { api } from "../lib/api";
import {
  DEFAULT_INDEX_CODE,
  INDEX_OPTIONS,
  hasChannel,
  indexName,
  isIndexCode,
} from "../lib/indexes";
import { describeDataReason, type DataStatus, type HistoryOverview } from "../lib/types";

/** 旧月线模型参数 → 周线模型参数；旧链接能恢复到同名时间窗口。 */
const LEGACY_MODEL_MAP: Record<string, CurrentModel> = {
  trailing_120m: "trailing_10y_weekly",
  since_inception: "since_inception_weekly",
};

function resolveModel(raw: string | null): CurrentModel {
  if (raw && LEGACY_MODEL_MAP[raw]) return LEGACY_MODEL_MAP[raw];
  return raw === "since_inception_weekly" ? "since_inception_weekly" : "trailing_10y_weekly";
}

function DataStatusBar({ status }: { status: DataStatus | null }) {
  if (!status) return null;
  // ok 态只留两件事：数据截至 + 来源；其余元信息收进悬浮提示
  const extra: string[] = [];
  if (status.expected_close_date) extra.push(`应完成收盘 ${status.expected_close_date}`);
  if (status.daily_last_date) extra.push(`日线 ${status.daily_last_date}`);
  if (status.captured_at) extra.push(`抓取 ${new Date(status.captured_at).toLocaleString("zh-CN")}`);
  return (
    <div className="data-status" aria-live="polite" title={extra.join(" · ") || undefined}>
      {status.state === "empty" && (
        <span className="stale">暂无数据：等待首次刷新</span>
      )}
      {status.state === "stale" && (
        <span className="stale">
          数据可能过期：截至 {status.data_cutoff_week ?? "未知"}
          {status.expected_cutoff_week ? `（期望 ${status.expected_cutoff_week}）` : ""}
        </span>
      )}
      {status.state === "error" && (
        <span className="stale">
          数据异常{status.reason ? `：${describeDataReason(status.reason)}` : ""}
        </span>
      )}
      {status.data_cutoff_week && status.state === "ok" && (
        <span>数据截至 {status.data_cutoff_week}</span>
      )}
      {status.provider && status.state === "ok" && <span>来源 {status.provider}</span>}
    </div>
  );
}

function PageInner() {
  const router = useRouter();
  const params = useSearchParams();
  const rawTab = params.get("tab");
  const historyOpen = params.get("history") === "1";
  const windowParam = params.get("window") ?? "";
  const rawModel = params.get("model");
  const modelParam: CurrentModel = resolveModel(rawModel);
  const rawIndex = params.get("index");
  const code = isIndexCode(rawIndex) ? rawIndex : DEFAULT_INDEX_CODE;
  const channelEnabled = hasChannel(code);
  const star50Selected = code === "000688";

  const [overview, setOverview] = useState<HistoryOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [tick, setTick] = useState(0); // 重试与「获取最新」成功后重载
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  // 刷新是页面唯一写操作：disabled 防进行中重入之外，再加 3s 冷却，
  // 弱网下「按钮恢复可点 → 后端刚完成」的窗口里连点不会触发重叠刷新
  const lastRefreshAt = useRef(0);

  // 历史窗口默认取第一个；默认值不写进 URL，保持地址干净
  const selectedWindow =
    windowParam && (overview?.windows.some((w) => w.stable_id === windowParam) || windowParam === "all")
      ? windowParam
      : (overview?.windows[0]?.stable_id ?? "");

  const setQuery = useCallback(
    (patch: Record<string, string>) => {
      const next = new URLSearchParams(params.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v) next.set(k, v);
        else next.delete(k);
      }
      router.replace(`?${next.toString()}`, { scroll: false });
    },
    [params, router],
  );

  // 旧链接迁移：tab=history → history=1；tab=current/valuation → 合并视图，直接删掉 tab
  useEffect(() => {
    if (!rawTab) return;
    setQuery(rawTab === "history" ? { tab: "", history: "1" } : { tab: "" });
  }, [rawTab, setQuery]);

  // 旧月线模型参数就地换成周线参数（replace，不留历史记录）
  useEffect(() => {
    if (!rawModel) return;
    const mapped = LEGACY_MODEL_MAP[rawModel];
    if (mapped) setQuery({ model: mapped });
  }, [rawModel, setQuery]);

  // 键盘快捷：←/→ 切指数；输入控件聚焦时不抢键
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const i = INDEX_OPTIONS.findIndex((o) => o.code === code);
        const next = i < 0 ? 0 : (i + (e.key === "ArrowRight" ? 1 : -1) + INDEX_OPTIONS.length) % INDEX_OPTIONS.length;
        e.preventDefault();
        setQuery({ index: INDEX_OPTIONS[next].code, window: "", history: "" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [code, setQuery]);

  useEffect(() => {
    if (!channelEnabled) {
      setOverview(null);
      setOverviewError(null);
      return;
    }
    let cancelled = false;
    api
      .history(code)
      .then((data) => {
        if (!cancelled) {
          setOverview(data);
          setOverviewError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setOverviewError(err instanceof Error ? err.message : "加载失败");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [code, channelEnabled, tick]);

  const onRefresh = useCallback(() => {
    const now = Date.now();
    if (now - lastRefreshAt.current < 3000) return;
    setRefreshing(true);
    setRefreshNote(null);
    setRefreshError(null);
    api
      .refresh(code)
      .then((result) => {
        setRefreshNote(result.message);
        setTick((t) => t + 1);
      })
      .catch((err: unknown) => {
        setRefreshError(err instanceof Error ? err.message : "获取失败");
      })
      .finally(() => {
        setRefreshing(false);
        // 冷却从「按钮恢复可点」起算：按钮恢复瞬间的连点会被吞掉
        lastRefreshAt.current = Date.now();
      });
  }, [code]);

  return (
    <main>
      <header className="site">
        <a href="/" className="back-home">← 返回首页</a>
        <div className="site-top">
          <div>
            <div className="eyebrow">宽基趋势观察 · INDEX TRENDS</div>
            <h1>
              {indexName(code)}
              {star50Selected
                ? " · 定投策略"
                : channelEnabled
                  ? " · 通道与估值"
                  : " · 估值分位"}
            </h1>
          </div>
          <div className="site-top-actions">
            <button type="button" className="refresh" disabled={refreshing} onClick={onRefresh}>
              {refreshing ? "正在获取…" : "获取最新"}
            </button>
          </div>
        </div>
        <p className="subtitle">
          {star50Selected
            ? "比半年均价定基础档位，比月均价微调，588000 期权隐波提供加码信号。"
            : channelEnabled
            ? "上面看当前通道位置，下面看 PB / PE 估值分位；历史回溯在弹框里回看各段通道的历史表现。描述相对趋势的位置，不构成买卖建议。"
            : "PB / PE-TTM 近10年分位，看它相对自身历史估值处在什么位置。不构成买卖建议。"}
        </p>
      </header>

      {refreshNote && (
        <div className="message" role="status" aria-live="polite">
          {refreshNote}
        </div>
      )}
      {refreshError && (
        <div className="message error" role="alert">
          获取失败：{refreshError}
        </div>
      )}

      <nav className="picker" aria-label="指数切换">
        {INDEX_OPTIONS.map((option) => (
          <button
            key={option.code}
            aria-current={code === option.code}
            onClick={() => setQuery({ index: option.code, window: "", history: "" })}
          >
            {option.name}
          </button>
        ))}
      </nav>

      {rawIndex && rawIndex !== code && (
        <div className="message">未收录指数 {rawIndex}，当前显示 {indexName(code)}。</div>
      )}

      {channelEnabled && <DataStatusBar status={overview?.data_status ?? null} />}

      {overviewError && (
        <div className="message error" role="alert">
          数据加载失败：{overviewError}
          <br />
          <button className="retry-btn" onClick={() => setTick((t) => t + 1)}>
            重试
          </button>
        </div>
      )}

      {star50Selected && <Star50StrategyCard reloadKey={tick} />}

      {/* 沪深300：通道 + 估值同页 */}
      {channelEnabled && (
        <>
          <CurrentTab
            code={code}
            selected={modelParam}
            reloadKey={tick}
            onSelect={(model) => setQuery({ model })}
            onGoHistory={() => setQuery({ history: "1" })}
          />
          <div className="section-divider">② 估值分位 · 独立口径（理杏仁 PB/PE，不叠通道）</div>
          <ValuationTab code={code} reloadKey={tick} hasChannel />
        </>
      )}

      {/* 创业板50：纯估值 */}
      {!channelEnabled && <ValuationTab code={code} reloadKey={tick} />}

      {historyOpen && overview && (
        <HistoryModal
          code={code}
          overview={overview}
          selected={selectedWindow}
          reloadKey={tick}
          onSelect={(stableId) => setQuery({ window: stableId, history: "1" })}
          onClose={() => setQuery({ history: "" })}
        />
      )}

      <details className="caliber-ref">
        <summary>口径说明（首次使用展开一次即可）</summary>
        <ul>
          <li>
            <b>通道位置</b> =（收盘 − 下轨）÷（上轨 − 下轨）× 100；上/下轨由所选时间窗内的周收盘
            线性回归 + 2×标准差推出。区域阈值 25 / 75 只是阅读分层，不是买卖信号。
          </li>
          <li>
            <b>历史回溯</b>的竖线右侧是<b>观察区</b>——拟合结束后模型冻结、用后续真实价格检验；
            相邻窗口拟合区间重叠约 7 年，彼此不是独立样本，「全历史」是全样本拟合、非样本外验证。
          </li>
          <li>
            <b>估值分位</b>（PB / PE-TTM）来自理杏仁、总市值加权，分 10 年 / 5 年两个窗口；
            ROE 由 PB÷PE 推导。分位是相对自身历史的贵贱，与通道是两套独立口径。
          </li>
          <li>
            <b>科创50 定投</b>：比半年均价定基础档（±20% / ±10% 分档），比月均价偏离 ±10% 再微调
            ±10 个百分点，年内隐波分位超 80% 整体 ×1.3。
          </li>
        </ul>
      </details>

      <p className="keys-hint">键盘：← → 切换指数</p>
    </main>
  );
}

export default function Page() {
  return (
    <Suspense
      fallback={
        <main>
          <header className="site">
            <div className="eyebrow">宽基趋势观察 · INDEX TRENDS</div>
            <h1>加载中…</h1>
          </header>
          <div className="chart-skeleton">正在加载…</div>
        </main>
      }
    >
      <PageInner />
    </Suspense>
  );
}
