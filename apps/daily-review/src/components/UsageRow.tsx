"use client";

// 单日 Token 用量摘要行：每机只看总 token 与缓存率。取数失败（后端未升级 / 404）时整行不渲染。
import { machineMeta, usageByMachine, type UsageBucket } from "@/lib/api";
import { useUsage } from "@/lib/hooks";

/** 1234 → 1.2k，1200000 → 1.2M */
export function fmtTokens(n: number | undefined): string {
  if (n == null || Number.isNaN(n)) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** 缓存率 = 缓存读取 / 总输入（input_tokens 已扣除 cache_read），无输入时返回 null */
function cacheRate(bucket: UsageBucket): number | null {
  const input = bucket.input_tokens + bucket.cache_read_tokens;
  if (input <= 0) return null;
  return bucket.cache_read_tokens / input;
}

function fmtRate(r: number | null): string {
  return r == null ? "-" : `${(r * 100).toFixed(1)}%`;
}

function MachineUsage({ m, bucket }: { m: string; bucket: UsageBucket }) {
  const meta = machineMeta(m);
  const total = bucket.input_tokens + bucket.output_tokens;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-gray-500">
      <span className={`inline-block w-2 h-2 rounded-full ${meta.dot}`} />
      {meta.label}
      <span className="text-gray-700 tabular-nums">
        {fmtTokens(total)} · 缓存率 {fmtRate(cacheRate(bucket))}
      </span>
    </span>
  );
}

export function UsageRow({ date }: { date: string }) {
  const { data } = useUsage(date);
  if (!data) return null;
  const machines = Object.entries(usageByMachine(data));
  const t = data.totals;
  const total = t.input_tokens + t.output_tokens;
  return (
    <div className="flex items-center justify-center gap-5 flex-wrap mb-4 text-gray-400">
      {machines.map(([m, bucket]) => (
        <MachineUsage key={m} m={m} bucket={bucket} />
      ))}
      <span className="inline-flex items-center gap-1.5 text-xs text-gray-500 border-l border-gray-200 pl-5">
        合计{" "}
        <span className="text-gray-700 tabular-nums">
          {fmtTokens(total)} · 缓存率 {fmtRate(cacheRate(t))}
        </span>
      </span>
    </div>
  );
}
