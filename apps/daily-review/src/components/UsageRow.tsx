"use client";

// 单日 Token 用量摘要行：按「机器 × 工具」分类（win-dsh / win-codex / win-claude / nas-dsh …）。
// 分类口径：provider=claude-code → claude；codex / codex-chatgpt → codex；其余均为 DSH ledger 来源 → dsh。
// 取数失败（后端未升级 / 404）时整行不渲染。
import { machineMeta, type UsageData } from "@/lib/api";
import { useUsage } from "@/lib/hooks";

/** 1234 → 1.2k，1200000 → 1.2M */
export function fmtTokens(n: number | undefined): string {
  if (n == null || Number.isNaN(n)) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

type CatUsage = { input: number; output: number; cacheRead: number };

export function categoryOf(provider: string): "dsh" | "codex" | "claude" {
  if (provider === "claude-code") return "claude";
  if (provider === "codex" || provider === "codex-chatgpt") return "codex";
  return "dsh";
}

/** provider → 分类标签的机器前缀（win/nas） */
export function categoryLabel(machine: string, provider: string): string {
  const m = machine === "windows" ? "win" : machine === "nas" ? "nas" : machine;
  return `${m}-${categoryOf(provider)}`;
}

/** by_model → machine×category 汇总；label 如 win-dsh */
export function usageByCategory(data: UsageData): { label: string; machine: string; cat: CatUsage }[] {
  const map = new Map<string, { label: string; machine: string; cat: CatUsage }>();
  for (const r of data.by_model ?? []) {
    const cat = categoryOf(r.provider);
    const machine = r.machine === "windows" ? "win" : r.machine === "nas" ? "nas" : r.machine;
    const label = `${machine}-${cat}`;
    const cur = map.get(label) ?? { label, machine: r.machine, cat: { input: 0, output: 0, cacheRead: 0 } };
    cur.cat.input += r.input_tokens;
    cur.cat.output += r.output_tokens;
    cur.cat.cacheRead += r.cache_read_tokens;
    map.set(label, cur);
  }
  // win 在前、nas 在后；组内 dsh → codex → claude
  const order = { win: 0, nas: 1 } as Record<string, number>;
  const catOrder = { dsh: 0, codex: 1, claude: 2 } as Record<string, number>;
  return [...map.values()]
    .filter((c) => c.cat.input + c.cat.output + c.cat.cacheRead > 0)
    .sort(
      (a, b) =>
        (order[a.label.split("-")[0]] ?? 9) - (order[b.label.split("-")[0]] ?? 9) ||
        catOrder[a.label.split("-")[1]] - catOrder[b.label.split("-")[1]],
    );
}

function CategoryUsage({ label, machine, cat }: { label: string; machine: string; cat: CatUsage }) {
  const meta = machineMeta(machine);
  const total = cat.input + cat.output;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-gray-500">
      <span aria-hidden className={`inline-block w-2 h-2 rounded-full ${meta.dot}`} />
      {label}
      <span className="text-gray-700 tabular-nums">{fmtTokens(total)}</span>
    </span>
  );
}

export function UsageRow({ date }: { date: string }) {
  const { data, error, retry } = useUsage(date);
  // 取数失败：不阻塞主内容，但给一行弱提示 + 就地重试，区别于「当天没有用量」
  if (error) {
    return (
      <div className="flex items-center justify-center gap-2 mb-4 text-xs text-gray-500">
        <span>当日用量加载失败（后端可能未启动）</span>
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
    );
  }
  // 加载中：占位保持行高，避免热力图与用量行错峰出现时的布局抖动
  if (!data) return <div className="h-4 mb-4" aria-hidden />;
  const cats = usageByCategory(data);
  const all = cats.reduce(
    (acc, c) => {
      acc.input += c.cat.input;
      acc.output += c.cat.output;
      acc.cacheRead += c.cat.cacheRead;
      return acc;
    },
    { input: 0, output: 0, cacheRead: 0 },
  );
  return (
    <div className="flex items-center justify-center gap-5 flex-wrap mb-4 text-gray-500">
      {/* 机器色图例：圆点颜色 ↔ 主机名映射就地可见，不用到贡献明细里找 */}
      <span className="inline-flex items-center gap-3 text-[11px] text-gray-500">
        {(["windows", "nas"] as const).map((m) => {
          const meta = machineMeta(m);
          return (
            <span key={m} className="inline-flex items-center gap-1">
              <span aria-hidden className={`inline-block w-2 h-2 rounded-full ${meta.dot}`} />
              {meta.label}
            </span>
          );
        })}
      </span>
      <span aria-hidden className="border-l border-gray-200 h-3" />
      {cats.map((c) => (
        <CategoryUsage key={c.label} label={c.label} machine={c.machine} cat={c.cat} />
      ))}
      <span className="inline-flex items-center gap-1.5 text-xs text-gray-500 border-l border-gray-200 pl-5">
        合计{" "}
        <span
          tabIndex={0}
          className="text-gray-700 tabular-nums rounded outline-none focus-visible:ring-1 focus-visible:ring-blue-300"
          aria-label={`合计 ${fmtTokens(all.input + all.output)}，缓存率 ${all.input + all.cacheRead > 0 ? `${((all.cacheRead / (all.input + all.cacheRead)) * 100).toFixed(1)}%` : "-"}（缓存读取 ÷ 输入+缓存读取）`}
          title="缓存命中率 = 缓存读取 token ÷（输入 token + 缓存读取 token），越高代表越省 token"
        >
          {fmtTokens(all.input + all.output)} · 缓存率{" "}
          {all.input + all.cacheRead > 0 ? `${((all.cacheRead / (all.input + all.cacheRead)) * 100).toFixed(1)}%` : "-"}
        </span>
      </span>
    </div>
  );
}
