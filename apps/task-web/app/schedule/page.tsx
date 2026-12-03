"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import type { ScheduleDayView, ScheduleSummaryDay, ScheduleTaskView } from "@/lib/api";
import { apiGet } from "@/lib/api";
import MonthCalendar from "@/components/MonthCalendar";
import DayTimeline from "@/components/DayTimeline";

const WEEKDAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function fmtDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function validDate(s: string | null): string | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  return Number.isNaN(new Date(`${s}T00:00:00`).getTime()) ? null : s;
}

/** 异常槽：实际失败（failed/timeout/interrupted）或 pending（已过计划时刻暂无记录）。 */
function hasIssue(t: ScheduleTaskView): boolean {
  return t.slots.some(
    (s) => s.kind === "pending"
      || (s.run != null && ["failed", "timeout", "interrupted"].includes(s.run.status)),
  );
}

function ScheduleInner() {
  const sp = useSearchParams();
  const router = useRouter();
  const todayStr = fmtDate(new Date());
  const initialDate = validDate(sp.get("date")) ?? todayStr;

  const [date, setDate] = useState(initialDate);
  const [viewYear, setViewYear] = useState(() => Number(initialDate.slice(0, 4)));
  const [viewMonth, setViewMonth] = useState(() => Number(initialDate.slice(5, 7)));
  const [summary, setSummary] = useState<Record<string, ScheduleSummaryDay>>({});
  const [day, setDay] = useState<ScheduleDayView | null>(null);
  const [onlyIssue, setOnlyIssue] = useState(false);
  const [error, setError] = useState("");

  const loadSummary = useCallback(async (y: number, m: number) => {
    try {
      const from = `${y}-${pad(m)}-01`;
      const to = `${y}-${pad(m)}-${pad(new Date(y, m, 0).getDate())}`;
      const data = await apiGet<{ days: ScheduleSummaryDay[] }>(
        `/schedule/summary?from=${from}&to=${to}`);
      const map: Record<string, ScheduleSummaryDay> = {};
      for (const d of data.days) map[d.date] = d;
      setSummary(map);
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }, []);

  const loadDay = useCallback(async (d: string) => {
    try {
      const data = await apiGet<ScheduleDayView>(`/schedule/day?date=${d}`);
      setDay(data);
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    loadSummary(viewYear, viewMonth);
    const t = setInterval(() => loadSummary(viewYear, viewMonth), 30000);
    return () => clearInterval(t);
  }, [loadSummary, viewYear, viewMonth]);

  useEffect(() => {
    loadDay(date);
    const t = setInterval(() => loadDay(date), 5000);
    return () => clearInterval(t);
  }, [loadDay, date]);

  function selectDate(d: string) {
    setDate(d);
    setViewYear(Number(d.slice(0, 4)));
    setViewMonth(Number(d.slice(5, 7)));
    router.replace(`/schedule?date=${d}`, { scroll: false });
  }

  function shiftMonth(delta: number) {
    const nm = new Date(viewYear, viewMonth - 1 + delta, 1);
    setViewYear(nm.getFullYear());
    setViewMonth(nm.getMonth() + 1);
  }

  // 按当日最早槽位时间升序排列，时间轴从上到下即时间先后；无槽位的任务沉底
  const visibleTasks = useMemo(
    () => (day?.tasks ?? [])
      .filter((t) => !onlyIssue || hasIssue(t))
      .sort((a, b) => {
        const ka = a.slots.reduce<string | null>((min, s) => !min || s.at < min ? s.at : min, null) ?? "9999";
        const kb = b.slots.reduce<string | null>((min, s) => !min || s.at < min ? s.at : min, null) ?? "9999";
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      }),
    [day, onlyIssue],
  );

  const weekday = WEEKDAY_NAMES[new Date(`${date}T00:00:00`).getDay()];

  // legend 按当日实际出现的状态渲染（空态下 36 行只有空心圆时，不再列 5 个用不到的状态项）
  const legend = useMemo(() => {
    const items: { key: string; node: React.ReactNode }[] = [];
    let success = false, bad = false, missed = false, pending = false,
      running = false, planned = false, manual = false;
    for (const t of visibleTasks) {
      if (t.manual.length) manual = true;
      for (const s of t.slots) {
        if (s.kind === "planned") planned = true;
        else if (s.kind === "pending") pending = true;
        else if (s.run) {
          const st = s.run.status;
          if (st === "success") success = true;
          else if (st === "failed" || st === "timeout") bad = true;
          else if (st === "interrupted") missed = true;
          else if (st === "running" || st === "waiting") running = true;
        }
      }
    }
    if (success) items.push({ key: "success", node: <><i style={{ background: "#15803d" }} />成功</> });
    if (bad) items.push({ key: "bad", node: <><i style={{ background: "#b91c1c" }} />失败/超时</> });
    if (missed) items.push({ key: "missed", node: <><i style={{ background: "#6d28d9" }} />漏执行（中断补记）</> });
    if (pending) items.push({ key: "pending", node: <><i className="pending-dot" />待判定</> });
    if (running) items.push({ key: "running", node: <><i style={{ background: "#1d4ed8" }} />运行中/等待</> });
    if (planned) items.push({ key: "planned", node: <><i className="hollow" />未来计划</> });
    if (manual) items.push({ key: "manual", node: <><i className="sq" />手动触发</> });
    if (date === todayStr) items.push({ key: "now", node: <>红线=现在</> });
    return items;
  }, [visibleTasks, date, todayStr]);

  return (
    <div>
      <div className="filters">
        <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer", fontSize: 13 }}>
          <input type="checkbox" checked={onlyIssue} onChange={(e) => setOnlyIssue(e.target.checked)} />
          只看异常
        </label>
        <span className="muted">显示 {visibleTasks.length} 个任务</span>
      </div>
      {error && <p className="error-text">{error}</p>}
      <div className="schedule-layout">
        <MonthCalendar
          viewYear={viewYear}
          viewMonth={viewMonth}
          selectedDate={date}
          days={summary}
          todayStr={todayStr}
          onSelectDate={selectDate}
          onShiftMonth={shiftMonth}
        />
        <div className="panel day-panel">
          <div className="cal-head">
            <span className="cal-title">{date}</span>
            <span className="muted">周{weekday}</span>
            {date === todayStr && <span className="badge" style={{ background: "#2563eb" }}>今天</span>}
          </div>
          <DayTimeline tasks={visibleTasks} date={date} todayStr={todayStr} />
          <div className="legend">
            {legend.map((it) => <span key={it.key}>{it.node}</span>)}
            {legend.length === 0 && <span>该筛选条件下无任务</span>}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function SchedulePage() {
  return (
    <Suspense fallback={<p className="muted">加载中…</p>}>
      <ScheduleInner />
    </Suspense>
  );
}
