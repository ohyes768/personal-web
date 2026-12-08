export type IntegrationState = {
  phase?: string;
  tags_updated?: number;
  device_published?: boolean;
  metadata_errors?: {title: string; message: string}[];
  ma?: {status: string; message?: string};
};

type Generation = {status: string; error?: string | null; integration?: IntegrationState};
type Presentation = {tone: "info" | "success" | "warning"; message: string; stages?: {label: string; state: "done" | "current" | "pending" | "failed"}[]};

function stages(first: "done" | "current" | "pending" | "failed", second: "done" | "current" | "pending" | "failed", third: "done" | "current" | "pending" | "failed") {
  return [{label: "校验音频信息", state: first}, {label: "同步到设备", state: second}, {label: "设备就绪", state: third}];
}

export function describeGeneration(generation?: Generation): Presentation | null {
  if (!generation || generation.status === "idle") return null;
  // 失败时进度条不能消失：标出停在哪一步，比一句错误码好定位。
  if (generation.status === "failed") {
    const error = generation.error || "";
    const failedTag = /校验|音频信息|标签|文件/.test(error);
    return {tone: "warning", message: generation.error || "生成失败，可检查合集下载是否完整后重试",
      stages: failedTag ? stages("failed", "pending", "pending") : stages("done", "failed", "pending")};
  }
  const state = generation.integration;
  if (generation.status === "running") {
    if (state?.phase === "syncing") {
      return {tone: "info", message: state.ma?.message || (state.ma?.status === "verifying"
        ? "正在核对所选合集的曲目…" : "设备歌单已生成，正在同步到音频设备…"), stages: stages("done", "current", "pending")};
    }
    return {tone: "info", message: `正在校验并补齐音频信息${state?.tags_updated ? `，已更新 ${state.tags_updated} 首` : ""}…`, stages: stages("current", "pending", "pending")};
  }
  if (state?.ma?.status === "ready") return {tone: "success", message: "设备歌单已生成，音频设备已就绪。", stages: stages("done", "done", "done")};
  if (state?.ma?.status === "failed" || state?.ma?.status === "not_configured") {
    return {tone: "warning", message: `设备歌单已生成；${state.ma.message || "音频设备尚未就绪，可稍后重新生成同步。"}`, stages: stages("done", "done", "pending")};
  }
  // 设备未配置/无同步记录是常态而非故障：中性一句报就绪，不渲染 pending 阶段条
  //（pending chip 会显得"有东西没完成"，而它暗示的"重新生成"恰是别处警告的危险动作）。
  return {tone: "info", message: "设备歌单已生成，一切就绪。"};
}
