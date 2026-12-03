"use client";

/** 宽基趋势观察主页面：历史回溯 / 当前通道 / 估值分位三个 Tab（周线口径）。
 *
 * Tab、窗口、模型都编码在 URL 查询参数（tab/window/model），
 * 刷新和返回不换图；图表懒加载由 Tab 组件各自负责。
 */
import { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import CurrentTab, { type CurrentModel } from "../components/CurrentTab";
import HistoryTab from "../components/HistoryTab";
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
import type { DataStatus, HistoryOverview } from "../lib/types";

type Tab = "history" | "current" | "valuation";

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
  return (
    <div className="data-status">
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
        <span className="stale">数据异常{status.reason ? `：${status.reason}` : ""}</span>
      )}
      {status.data_cutoff_week && status.state === "ok" && (
        <span>数据截至 {status.data_cutoff_week}</span>
      )}
      {status.provider && <span>来源 {status.provider}</span>}
      {status.expected_close_date && <span>应完成收盘 {status.expected_close_date}</span>}
      {status.daily_last_date && <span>日线 {status.daily_last_date}</span>}
      {status.captured_at && (
        <span>抓取 {new Date(status.captured_at).toLocaleString("zh-CN")}</span>
      )}
    </div>
  );
}

function PageInner() {
  const router = useRouter();
  const params = useSearchParams();
  const rawTab = params.get("tab");
  const tab: Tab =
    rawTab === "current" ? "current" : rawTab === "valuation" ? "valuation" : "history";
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

  // 旧月线模型参数就地换成周线参数（replace，不留历史记录）
  useEffect(() => {
    if (!rawModel) return;
    const mapped = LEGACY_MODEL_MAP[rawModel];
    if (mapped) setQuery({ model: mapped });
  }, [rawModel, setQuery]);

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
      .finally(() => setRefreshing(false));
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
              {star50Selected ? " · 定投策略" : channelEnabled && tab !== "valuation" ? " · 线性回归通道" : " · 估值分位"}
            </h1>
          </div>
          <button type="button" className="refresh" disabled={refreshing} onClick={onRefresh}>
            {refreshing ? "正在获取…" : "获取最新"}
          </button>
        </div>
        <p className="subtitle">
          {star50Selected
            ? "MA120 定基础档位，MA20 微调，588000 期权隐波提供加码信号。"
            : channelEnabled && tab !== "valuation"
            ? "周收盘拟合的长期趋势通道，回看它在历史上的表现，观察当前指数位置。描述相对趋势的位置，不构成买卖建议。"
            : "PB / PE-TTM 近10年分位，看它相对自身历史估值处在什么位置。不构成买卖建议。"}
        </p>
      </header>

      {refreshNote && <div className="message">{refreshNote}</div>}
      {refreshError && <div className="message error">获取失败：{refreshError}</div>}

      <nav className="tabs" aria-label="指数切换">
        {INDEX_OPTIONS.map((option) => (
          <button
            key={option.code}
            aria-current={code === option.code}
            onClick={() => setQuery({ index: option.code })}
          >
            {option.name}
          </button>
        ))}
      </nav>

      {channelEnabled && (
        <nav className="tabs" aria-label="页面切换">
          <button aria-current={tab === "history"} onClick={() => setQuery({ tab: "history", window: windowParam })}>
            历史回溯
          </button>
          <button aria-current={tab === "current"} onClick={() => setQuery({ tab: "current", model: modelParam })}>
            当前通道
          </button>
          <button aria-current={tab === "valuation"} onClick={() => setQuery({ tab: "valuation" })}>
            估值分位
          </button>
        </nav>
      )}

      {channelEnabled && tab !== "valuation" && (
        <DataStatusBar status={overview?.data_status ?? null} />
      )}

      {overviewError && (
        <div className="message error">
          数据加载失败：{overviewError}
          <br />
          <button className="retry-btn" onClick={() => setTick((t) => t + 1)}>
            重试
          </button>
        </div>
      )}

      {star50Selected && <Star50StrategyCard reloadKey={tick} />}
      {!channelEnabled && <ValuationTab code={code} reloadKey={tick} />}

      {channelEnabled && tab === "history" &&
        (overview ? (
          <HistoryTab
            code={code}
            overview={overview}
            selected={selectedWindow}
            reloadKey={tick}
            onSelect={(stableId) => setQuery({ tab: "history", window: stableId })}
          />
        ) : (
          !overviewError && <div className="message">加载中…</div>
        ))}

      {channelEnabled && tab === "current" && (
        <CurrentTab
          code={code}
          selected={modelParam}
          reloadKey={tick}
          onSelect={(model) => setQuery({ tab: "current", model })}
          onGoHistory={() => setQuery({ tab: "history", window: "" })}
        />
      )}

      {channelEnabled && tab === "valuation" && (
        <ValuationTab code={code} reloadKey={tick} hasChannel />
      )}
    </main>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<main>加载中…</main>}>
      <PageInner />
    </Suspense>
  );
}
