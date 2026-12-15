"use client";

// 首页 = 日报正文 + 日历翻页（‹ 日期 ›），进来直接看内容，不再先点列表。
// 默认展示最近一篇；按天翻页，超出已有范围显示空态并可就地生成。
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useDailyIndex, useReport, generateReport } from "@/lib/hooks";
import { Markdown } from "@/components/Markdown";
import { ContributionGrid } from "@/components/ContributionGrid";
import { UsageRow } from "@/components/UsageRow";
import { Empty, ErrorState, Loading } from "@/components/States";
import { addDays, todayStr } from "@/lib/time";

export default function DailyHomePage() {
  // useSearchParams 需要 Suspense 边界（静态预渲染下 Next 强制要求）
  return (
    <Suspense fallback={<Loading />}>
      <DailyHomeInner />
    </Suspense>
  );
}

function DailyHomeInner() {
  const router = useRouter();
  // 只调一次：byDate 与 dates 来自同一实例，生成后 reload 时两者同步刷新（两处调用会让 byDate 陈旧）
  const { dates, byDate, minDate, loading: idxLoading, error: idxError, reload: reloadIndex } = useDailyIndex();
  // 日期进 URL（?date=YYYY-MM-DD）：刷新/分享/换机器打开都落在同一天。
  // 初值读参数，非法参数回落昨天；索引就绪且用户没手动切过就吸附到最新一篇。
  const searchParams = useSearchParams();
  const paramDate = searchParams.get("date") ?? "";
  const validParam = /^\d{4}-\d{2}-\d{2}$/.test(paramDate) ? paramDate : "";
  const [date, setDate] = useState<string>(() => validParam || addDays(todayStr(), -1));
  // 带合法 ?date= 进入时视为已选定：吸附最新的 effect 不得覆盖深链日期
  const touched = useRef(!!validParam);
  useEffect(() => {
    if (!touched.current && !validParam && !idxLoading && dates.length) setDate(dates[dates.length - 1]);
  }, [idxLoading, dates, validParam]);
  const pick = (d: string) => {
    touched.current = true;
    setDate(d);
    // 同步 URL 但不入历史栈，避免翻页把返回键塞满
    router.replace(`/?date=${d}`, { scroll: false });
  };
  // 外部（浏览器前进/后退、粘贴链接）改 ?date= 时跟随
  useEffect(() => {
    if (validParam && validParam !== date) {
      touched.current = true;
      setDate(validParam);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [validParam]);

  const reportId = byDate[date];
  const { data, loading, error, reload } = useReport(reportId ?? "__none__");
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState("");
  // 生成成功的即时信号（报告卡加载出来前的「✓ 刚刚生成」，4 秒后消失）
  const [justGenerated, setJustGenerated] = useState(false);

  async function doGenerate() {
    setGenerating(true);
    setGenError("");
    try {
      const { id } = await generateReport("daily", date);
      await reloadIndex();
      router.refresh();
      setGenerating(false);
      setJustGenerated(true);
      window.setTimeout(() => setJustGenerated(false), 4000);
      if (id) reload();
    } catch (e) {
      setGenerating(false);
      setGenError(e instanceof Error ? e.message : String(e));
    }
  }

  const prev = addDays(date, -1);
  const next = addDays(date, 1);
  const today = todayStr();
  const atMin = date <= minDate;
  const atMax = date >= today;
  const latest = dates.length ? dates[dates.length - 1] : "";
  const atLatest = !latest || date >= latest;
  // 空态加速器：跳到上/下一篇有日报的日期（dates 升序）
  const prevReport = dates.filter((d) => d < date).pop();
  const nextReport = dates.find((d) => d > date);

  // ←/→ 键盘翻日（不干扰输入框与按钮内的方向键）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "BUTTON" || t.isContentEditable)) return;
      pick(e.key === "ArrowLeft" ? prev : next);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prev, next]);

  // 有日报的日期集合：热力图格子右上角白点标记
  const reportDates = useMemo(() => new Set(dates), [dates]);

  return (
    <div>
      {/* 贡献格子热力图：点击格子切到该日期，与下方翻页器共用同一 date 状态 */}
      <ContributionGrid selected={date} onSelect={pick} reportDates={reportDates} />

      {/* 日历翻页：‹ 日期 ›，今日之后不可前进；离开最新一篇时给「回到最新」一键 */}
      <div className="relative flex items-center justify-center gap-3 mb-7 max-w-[900px] mx-auto">
        <button
          onClick={() => pick(prev)}
          disabled={atMin}
          aria-label="前一天"
          className="px-3.5 py-2 text-sm rounded-md border border-gray-300 bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer focus-visible:ring-2 focus-visible:ring-blue-400 outline-none"
        >
          ‹
        </button>
        <span className="text-base font-semibold tabular-nums min-w-[110px] text-center">
          {date}
          {date === today && <span className="ml-1 text-xs font-normal text-gray-500">今天</span>}
        </span>
        <button
          onClick={() => pick(next)}
          disabled={atMax}
          aria-label="后一天"
          className="px-3.5 py-2 text-sm rounded-md border border-gray-300 bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer focus-visible:ring-2 focus-visible:ring-blue-400 outline-none"
        >
          ›
        </button>
        {!atLatest && (
          <button
            onClick={() => latest && pick(latest)}
            className="px-3 py-2 text-sm rounded-md border border-gray-300 bg-white text-gray-500 hover:bg-gray-50 cursor-pointer focus-visible:ring-2 focus-visible:ring-blue-400 outline-none"
          >
            回到最新
          </button>
        )}
        <span className="absolute -bottom-5 left-1/2 -translate-x-1/2 text-xs text-gray-500 whitespace-nowrap">
          ←/→ 切换日期 · 热力图方向键漫游
        </span>
      </div>

      {/* 当日 Token 用量：随日期翻页联动；后端未提供时整行消失，不影响主内容 */}
      <UsageRow date={date} />

      {idxLoading ? (
        <Loading />
      ) : idxError ? (
        <ErrorState error={idxError} onRetry={reloadIndex} />
      ) : !reportId ? (
        <div>
          {genError && <p className="text-sm text-red-600 mb-3">{genError}</p>}
          <Empty hint={`${date} 还没有日报`} />
          {!idxLoading && !idxError && (prevReport || nextReport) && (
            <div className="flex items-center justify-center gap-5 text-sm text-gray-500 mt-3">
              {prevReport && (
                <button onClick={() => pick(prevReport)} className="hover:text-gray-900 hover:underline underline-offset-2 cursor-pointer">
                  ← 上一篇 {prevReport}
                </button>
              )}
              {nextReport && (
                <button onClick={() => pick(nextReport)} className="hover:text-gray-900 hover:underline underline-offset-2 cursor-pointer">
                  下一篇 {nextReport} →
                </button>
              )}
            </div>
          )}
          <div className="flex justify-center mt-4">
            <button
              onClick={doGenerate}
              disabled={generating || date > today}
              className="px-4 py-1.5 text-sm rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              {generating ? "生成中…" : `生成 ${date} 日报`}
            </button>
          </div>
        </div>
      ) : loading ? (
        <Loading />
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : !data || !data.report ? (
        <Empty hint="报告不存在" />
        ) : (
        <>
          {justGenerated && <div className="text-center text-xs text-emerald-600 mb-3">✓ 刚刚生成</div>}
          <div className="bg-white border border-gray-200 rounded-lg p-5 max-w-[900px] mx-auto">
            {data.report.summary_md ? <Markdown md={data.report.summary_md} /> : <Empty hint="总结尚未生成" />}
          </div>
          {data.records.length > 0 && (
            <details className="mt-5 group max-w-[900px] mx-auto">
              <summary className="text-sm font-semibold text-gray-500 cursor-pointer select-none">
                原始记录 <span className="font-normal text-gray-500">{data.records.length}</span>
                <span className="ml-2 text-xs text-gray-500 group-open:hidden">展开</span>
              </summary>
              <div className="mt-2">
                <ul className="bg-white border border-gray-200 rounded-lg divide-y divide-gray-100">
                  {data.records.map((r, i) => (
                    <li key={i} className="flex gap-3 px-4 py-2.5 text-sm">
                      <span
                        className={`flex-none px-1.5 rounded text-[11px] leading-4 mt-0.5 ${
                          r.machine === "windows" ? "bg-sky-100 text-sky-700" : "bg-emerald-100 text-emerald-700"
                        }`}
                      >
                        {r.machine === "windows" ? "win" : "nas"}
                      </span>
                      <span className="text-gray-500 mr-1.5">{r.project}</span>
                      {r.title}
                    </li>
                  ))}
                </ul>
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );
}
