"use client";

// GitHub 贡献格子热力图：列=周（最新在右），行=周一~周日，起点对齐当周周一。
// 格子指标 = input+output tokens（不含 cache_read——cache 占比 ~98% 会把所有格子挤到最深档）。
//
// 分档阈值按 NAS 真实数据校准（usage?days=60，in+out 逐日求和，log 刻度）：
//   高产日 63M/45M/36M/12M/10M（11-13/14/15/12/25），日常 1.5M~4.8M，
//   低产日 8k~400k，非活跃日 0。
//   v0 空 / v1 >0~150k / v2 150k~1M / v3 1M~4M / v4 >4M
// 偏浅/偏深时直接调 THRESHOLDS。
import { useMemo, useRef } from "react";
import { categoryLabel, categoryOf, usageByCategory } from "@/components/UsageRow";
import { useUsageDays } from "@/lib/hooks";
import { addDays } from "@/lib/time";
import { fmtTokens } from "@/components/UsageRow";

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
  const { data, error, retry } = useUsageDays(DAYS);
  const gridRef = useRef<HTMLDivElement>(null);
  const today = new Date();
  const todayStrLocal = fmtDay(today);

  // 键盘漫游：格子方向键移动选择（←→=天，↑↓=7 天=周），Home/End=年初/今日。
  // 移动后把焦点带到目标格子（roving tabindex：仅选中格可 Tab）。
  const move = (from: string, delta: number) => {
    let nd = addDays(from, delta);
    if (nd > todayStrLocal) nd = todayStrLocal;
    onSelect(nd);
    requestAnimationFrame(() => {
      const el = gridRef.current?.querySelector<HTMLButtonElement>(`[data-date="${nd}"]`);
      el?.focus();
    });
  };

  // 按天汇总 in+out 供格子分档；另按「机器×工具」分类（win-dsh / win-codex / win-claude / nas-dsh …）
  // 汇总悬浮提示明细，与下方用量行口径一致
  const daily = useMemo(() => {
    const map = new Map<
      string,
      { inOut: number; calls: number; cats: { label: string; machine: string; tokens: number; cacheRead: number; input: number }[] }
    >();
    const ensure = (ds: string) =>
      map.get(ds) ?? map.set(ds, { inOut: 0, calls: 0, cats: [] }).get(ds)!;
    for (const r of data?.by_day_machine ?? []) {
      const cur = ensure(r.date);
      cur.inOut += r.input_tokens + r.output_tokens;
      cur.calls += r.calls;
    }
    // by_day_provider → 分类聚合（win-dsh / win-codex / win-claude / nas-dsh …）
    // 聚合键用「机器×类目」（categoryOf(provider)），而不是裸 provider：
    // 否则同机多个 provider 都归 dsh（workbuddy/zai/deepseek/minimax/qoder…）
    // 会生成多行同名 nas-dsh，悬浮看起来像没聚合。
    const catMap = new Map<string, { label: string; machine: string; tokens: number; cacheRead: number; input: number }>();
    for (const r of data?.by_day_provider ?? []) {
      const cat = categoryOf(r.provider);
      const key = `${r.date}|${r.machine}|${cat}`;
      const cur = catMap.get(key) ?? {
        label: categoryLabel(r.machine, r.provider),
        machine: r.machine,
        tokens: 0,
        cacheRead: 0,
        input: 0,
      };
      cur.tokens += r.input_tokens + r.output_tokens;
      cur.cacheRead += r.cache_read_tokens;
      cur.input += r.input_tokens;
      catMap.set(key, cur);
    }
    for (const [key, cat] of catMap) {
      ensure(key.split("|")[0]).cats.push(cat);
    }
    for (const v of map.values()) v.cats.sort((a, b) => b.tokens - a.tokens);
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

    const weeks: {
      date: string;
      inOut: number;
      cats: { label: string; tokens: number; cacheRead: number; input: number }[];
      future: boolean;
    }[][] = [];
    const cur = new Date(start);
    while (cur <= today) {
      const week: typeof weeks[number] = [];
      for (let i = 0; i < 7; i++) {
        const ds = fmtDay(cur);
        const stat = daily.get(ds);
        week.push({
          date: ds,
          inOut: stat?.inOut ?? 0,
          cats: stat?.cats ?? [],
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

  // 取数失败：与 UsageRow 同款弱提示+重试，不再静默消失（同一故障同一种表达）
  if (!data || !totals) {
    return error ? (
      <div className="flex items-center justify-center gap-2 mb-4 text-xs text-gray-500">
        <span>活跃热力图加载失败（后端可能未启动）</span>
        <button onClick={retry} className="text-gray-500 underline underline-offset-2 hover:text-gray-900 cursor-pointer">
          重试
        </button>
        {/* 恢复指引：健康检查深链，前端不硬编码端口 */}
        <a
          href="/review/api/health"
          target="_blank"
          rel="noopener noreferrer"
          className="text-gray-500 underline underline-offset-2 hover:text-gray-900 cursor-pointer"
        >
          检查后端
        </a>
      </div>
    ) : null;
  }

  // 标题分类小计：整窗 by_model 按 机器×工具 汇总，与用量行同口径
  const catTotals = usageByCategory(data).map((c) => ({
    label: c.label,
    tokens: c.cat.input + c.cat.output,
  }));

  // GitHub 风格：左侧周几列只标偶数行（二/四/六），一/三/五/日留白
  const DOW_LABELS = ["", "二", "", "四", "", "六", ""];

  return (
    <div className="mb-6 max-w-[1000px] mx-auto">
      <div className="text-xs text-gray-500 mb-2 tabular-nums">
        近一年 · {fmtTokens(totalInOut)} tokens
        {catTotals.length > 0 && (
          <span className="text-gray-500">
            {" "}
            （{catTotals.map((c) => `${c.label} ${fmtTokens(c.tokens)}`).join(" · ")}）
          </span>
        )}
      </div>
      <div className="overflow-x-auto pb-1">
        <div className="inline-flex flex-col">
          {/* 月份行：与周列对齐（每列 18px = 15px 格 + 3px 间距） */}
          <div className="relative h-4 mb-[2px]" style={{ marginLeft: 34 }}>
            {monthLabels.map(({ label, wi }) => (
              <span
                key={`${label}-${wi}`}
                className="absolute text-[11px] text-gray-500"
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
                <span key={i} className="h-[15px] text-[11px] leading-[15px] text-gray-500">
                  {d}
                </span>
              ))}
            </div>
            {/* 格子区：grid-rows-7 固定 7 行，列=周、行=周一~周日（缺了会退化成一排）；
                roving tabindex：仅选中格 tabIndex=0，方向键在格间漫游 */}
            <div ref={gridRef} role="group" aria-label="近一年活跃热力图" className="inline-grid grid-cols-none grid-rows-7 grid-flow-col gap-[3px]">
              {cells.map((week) =>
                week.map((c) => {
                  if (c.future) return null; // 今天之后不渲染
                  const lv = levelOf(c.inOut);
                  const sel = c.date === selected;
                  const rep = hasReport(c.date);
                  // 分类明细只在 tooltip 里展示，与用量行同口径（label tokens · 缓存率）
                  const catTip = c.cats
                    .map((cat) => {
                      const rate =
                        cat.input + cat.cacheRead > 0
                          ? ` · 缓存率 ${((cat.cacheRead / (cat.input + cat.cacheRead)) * 100).toFixed(1)}%`
                          : "";
                      return `\n${cat.label} ${fmtTokens(cat.tokens)}${rate}`;
                    })
                    .join("");
                  return (
                    <button
                      key={c.date}
                      data-date={c.date}
                      tabIndex={sel ? 0 : -1}
                      onClick={() => onSelect(c.date)}
                      onKeyDown={(e) => {
                        const step =
                          e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" ? -7 : e.key === "ArrowDown" ? 7 : 0;
                        // Home/End：注释宣称过的快捷键，补实现（最旧一天 / 今天，move 内会 clamp）
                        if (e.key === "Home") {
                          e.preventDefault();
                          move(c.date, -DAYS);
                        } else if (e.key === "End") {
                          e.preventDefault();
                          move(c.date, DAYS);
                        } else if (step) {
                          e.preventDefault();
                          move(c.date, step);
                        }
                      }}
                      aria-label={`${c.date} ${fmtTokens(c.inOut)}${rep ? " · 已生成日报" : ""}`}
                      title={`${c.date} · ${fmtTokens(c.inOut)}${catTip}${rep ? " · 已生成日报" : ""}`}
                      className={`relative w-[15px] h-[15px] rounded-[3px] ${LEVEL_CLASS[lv]} cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
                        sel ? "ring-2 ring-orange-400 ring-offset-0" : "hover:ring-1 hover:ring-gray-400"
                      }`}
                    >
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
          {/* 图例：5 档深浅 + 日报白点；「双机合计」说明绿色是 win+nas 汇总，不是 nas 专属色 */}
          <div className="flex items-center gap-2 mt-1.5 text-[11px] text-gray-500">
            <span>少</span>
            {LEVEL_CLASS.map((cls) => (
              <span key={cls} aria-hidden className={`inline-block w-[10px] h-[10px] rounded-[2px] ${cls}`} />
            ))}
            <span>多</span>
            <span className="ml-2 inline-flex items-center gap-1">
              <span aria-hidden className="inline-block w-[6px] h-[6px] rounded-full bg-white ring-1 ring-gray-400/70" />
              已生成日报
            </span>
            <span className="ml-2">颜色 = win+nas 合计</span>
          </div>
        </div>
      </div>
    </div>
  );
}
