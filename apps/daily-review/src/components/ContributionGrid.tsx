"use client";

// GitHub 贡献格子热力图：列=周（最新在右），行=周一~周日，起点对齐当周周一。
// 格子指标 = input+output tokens（不含 cache_read——cache 占比 ~98% 会把所有格子挤到最深档）。
//
// 分档阈值按 NAS 真实数据校准（usage?days=60，in+out 逐日求和，log 刻度）：
//   高产日 63M/45M/36M/12M/10M（11-13/14/15/12/25），日常 1.5M~4.8M，
//   低产日 8k~400k，非活跃日 0。
//   v0 空 / v1 >0~150k / v2 150k~1M / v3 1M~4M / v4 >4M
// 偏浅/偏深时直接调 THRESHOLDS。
import { useMemo } from "react";
import { usageByMachine } from "@/lib/api";
import { useUsageDays } from "@/lib/hooks";
import { fmtCost, fmtTokens } from "@/components/UsageRow";

const DAYS = 364; // 52 周（近一年），起点对齐当周周一
const THRESHOLDS = [150_000, 1_000_000, 4_000_000]; // v1 ≤150k，v2 ≤1M，v3 ≤4M，>4M 为 v4

const LEVEL_CLASS = [
  "bg-gray-100", // v0 空
  "bg-green-200",
  "bg-green-400",
  "bg-green-600",
  "bg-green-800",
];

function levelOf(inOut: number): number {
  if (inOut <= 0) return 0;
  let lv = 1;
  for (const t of THRESHOLDS) {
    if (inOut > t) lv++;
    else break;
  }
  return lv;
}

const fmtDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function ContributionGrid({
  selected,
  onSelect,
  reportDates,
}: {
  selected: string;
  onSelect: (date: string) => void;
  /** 已生成日报的日期集合：格子右上角白点标记 */
  reportDates?: ReadonlySet<string>;
}) {
  const { data } = useUsageDays(DAYS);

  // 同日可能两行（nas/windows），按 date 求和合并 in+out；附 calls/cost 供 tooltip；
  // 另记 win/nas 分机 in+out，供格子主导机器点与 tooltip 分机明细
  const daily = useMemo(() => {
    const map = new Map<string, { inOut: number; calls: number; cost: number; win: number; nas: number }>();
    for (const r of data?.by_day_machine ?? []) {
      const cur = map.get(r.date) ?? { inOut: 0, calls: 0, cost: 0, win: 0, nas: 0 };
      const inOut = r.input_tokens + r.output_tokens;
      cur.inOut += inOut;
      cur.calls += r.calls;
      cur.cost += r.cost;
      if (r.machine === "windows") cur.win += inOut;
      else if (r.machine === "nas") cur.nas += inOut;
      map.set(r.date, cur);
    }
    return map;
  }, [data]);

  // 周列：从 start（N 天前对齐周一）到今天
  const cells = useMemo(() => {
    const today = new Date();
    const todayStr = fmtDay(today);
    const start = new Date(today);
    start.setDate(start.getDate() - (DAYS - 1));
    const dow = (start.getDay() + 6) % 7; // 周一=0
    start.setDate(start.getDate() - dow);

    const weeks: { date: string; inOut: number; calls: number; cost: number; win: number; nas: number; future: boolean }[][] = [];
    const cur = new Date(start);
    while (cur <= today) {
      const week: typeof weeks[number] = [];
      for (let i = 0; i < 7; i++) {
        const ds = fmtDay(cur);
        const stat = daily.get(ds);
        week.push({
          date: ds,
          inOut: stat?.inOut ?? 0,
          calls: stat?.calls ?? 0,
          cost: stat?.cost ?? 0,
          win: stat?.win ?? 0,
          nas: stat?.nas ?? 0,
          future: ds > todayStr,
        });
        cur.setDate(cur.getDate() + 1);
      }
      weeks.push(week);
    }
    return weeks;
  }, [daily]);

  const hasReport = (d: string) => reportDates?.has(d) ?? false;

  const totals = data?.totals;
  const totalInOut = totals ? totals.input_tokens + totals.output_tokens : 0;

  // 月份标签：每个月取其覆盖的第一个周列（同月只标一次）
  const monthLabels = useMemo(() => {
    const seen = new Map<string, number>(); // "YYYY-MM" -> week index
    cells.forEach((week, wi) => {
      const first = week.find((c) => !c.future);
      if (!first) return;
      const key = first.date.slice(0, 7);
      if (!seen.has(key)) seen.set(key, wi);
    });
    return [...seen.entries()].map(([key, wi]) => ({ label: `${Number(key.slice(5, 7))}月`, wi }));
  }, [cells]);

  if (!data || !totals) return null; // 取数失败/旧后端：热力图整体隐藏，不阻塞下方内容

  // GitHub 风格：左侧周几列只标偶数行（二/四/六），一/三/五/日留白
  const DOW_LABELS = ["", "二", "", "四", "", "六", ""];

  return (
    <div className="mb-6 max-w-[1000px] mx-auto">
      <div className="text-xs text-gray-400 mb-2 tabular-nums">
        近一年 · {totals.calls} 次 · {fmtTokens(totalInOut)} tokens
      </div>
      <div className="overflow-x-auto pb-1">
        <div className="inline-flex flex-col">
          {/* 月份行：与周列对齐（每列 18px = 15px 格 + 3px 间距） */}
          <div className="relative h-4 mb-[2px]" style={{ marginLeft: 34 }}>
            {monthLabels.map(({ label, wi }) => (
              <span
                key={`${label}-${wi}`}
                className="absolute text-[10px] text-gray-400"
                style={{ left: wi * 18 }}
              >
                {label}
              </span>
            ))}
          </div>
          <div className="flex">
            {/* 左侧周几列 */}
            <div className="grid grid-rows-7 gap-[3px] mr-1 shrink-0" style={{ width: 30 }}>
              {DOW_LABELS.map((d, i) => (
                <span key={i} className="h-[15px] text-[10px] leading-[15px] text-gray-400">
                  {d}
                </span>
              ))}
            </div>
            {/* 格子区：grid-rows-7 固定 7 行，列=周、行=周一~周日（缺了会退化成一排） */}
            <div className="inline-grid grid-cols-none grid-rows-7 grid-flow-col gap-[3px]">
              {cells.map((week) =>
                week.map((c) => {
                  if (c.future) return null; // 今天之后不渲染
                  const lv = levelOf(c.inOut);
                  const sel = c.date === selected;
                  const rep = hasReport(c.date);
                  // 主导机器：某台占当日 in+out >80% 时，格子中心放机器色点（sky=win / emerald=nas）
                  const both = c.win + c.nas;
                  const dom = c.inOut > 0 && both > 0 ? (c.win > c.nas * 4 ? "win" : c.nas > c.win * 4 ? "nas" : "") : "";
                  return (
                    <button
                      key={c.date}
                      onClick={() => onSelect(c.date)}
                      aria-label={`${c.date} ${c.calls} 次${rep ? " · 已生成日报" : ""}`}
                      title={`${c.date} · ${c.calls} 次 · in+out ${fmtTokens(c.inOut)}${
                        both > 0 ? `（win ${fmtTokens(c.win)} / nas ${fmtTokens(c.nas)}）` : ""
                      } · ${fmtCost(c.cost)}${rep ? " · 已生成日报" : ""}`}
                      className={`relative w-[15px] h-[15px] rounded-[3px] ${LEVEL_CLASS[lv]} cursor-pointer ${
                        sel ? "ring-2 ring-orange-400 ring-offset-0" : "hover:ring-1 hover:ring-gray-400"
                      }`}
                    >
                      {dom && (
                        <span
                          aria-hidden
                          className={`absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[4px] h-[4px] rounded-full ${
                            dom === "win" ? "bg-sky-500" : "bg-emerald-500"
                          }`}
                        />
                      )}
                      {rep && (
                        // 日报已生成：右上角白点（中心点留给机器分布，位置区分语义，不加图例）
                        <span aria-hidden className="absolute -right-[2px] -top-[2px] w-[4px] h-[4px] rounded-full bg-white ring-1 ring-gray-400/70" />
                      )}
                    </button>
                  );
                }),
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
