"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  ApiError,
  type ServiceListItem,
  type SummaryResponse,
} from "@/lib/api";
import { describeJob, waitForJob } from "@/lib/jobs";
import { resourceScale } from "@/lib/metrics";
import { matchesTags } from "@/lib/tagFilter";
import {
  formatClock,
  HEALTH,
  RUNTIME,
  tlsErrorHint,
  tlsInvalidReason,
  tlsNotApplicableLabel,
  tlsNotApplicableReason,
  tlsTone,
} from "@/lib/status";
import { DockerNotice } from "@/components/DockerNotice";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { usePageShortcuts } from "@/hooks/usePageShortcuts";
import { ResourceCell } from "@/components/ResourceCell";
import { SafeLink, Spinner, StateBadge, Toast } from "@/components/Widgets";
import { TagBadge } from "@/components/TagBadge";
import { ServiceInfoEditor } from "@/components/ServiceInfoEditor";
import { TagEditor } from "@/components/TagEditor";
import { TagFilterBar } from "@/components/TagFilterBar";

export default function HomePage() {
  return <ServiceList />;
}

function ServiceList() {
  const [items, setItems] = useState<ServiceListItem[]>([]);
  // load 依赖 items 长度判断「首载还是刷新」，用 ref 避免 load 随 items 重建、触发重复拉取
  const itemsRef = useRef<ServiceListItem[]>([]);
  itemsRef.current = items;
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<SummaryResponse | null>(null);
  const [query, setQuery] = useState("");
  // 搜索防抖：避免逐键打请求，输入停 300ms 再查
  const debouncedQuery = useDebouncedValue(query, 300);
  // 标签筛选（多选 AND）与标签编辑弹窗
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [editingTags, setEditingTags] = useState<ServiceListItem | null>(null);
  const [savingTags, setSavingTags] = useState(false);
  // 编辑弹窗：名称 + 用途（+ 尚未登记时的主入口 URL）
  const [editingInfo, setEditingInfo] = useState<ServiceListItem | null>(null);
  const [savingInfo, setSavingInfo] = useState(false);
  // 键盘加速器：/ 聚焦搜索，Esc 清空搜索与标签筛选（弹窗打开时让位）
  const searchRef = useRef<HTMLInputElement>(null);
  usePageShortcuts({
    searchRef,
    onEscape: () => {
      setQuery("");
      setTagFilter([]);
    },
    enabled: !editingTags && !editingInfo,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 移除服务的两步确认（与容器页删除同款 inline 确认，不再用原生 confirm）
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [toastKind, setToastKind] = useState<"ok" | "error">("ok");
  function notify(message: string, kind: "ok" | "error" = "ok") {
    setToastKind(kind);
    setToast(message);
  }
  // 刷新任务在后台跑，按钮各自转圈；两类任务互不阻塞。
  const [pending, setPending] = useState<{ docker: boolean }>({ docker: false });
  const aborters = useRef<Set<AbortController>>(new Set());
  // 同一类任务的防重入（state 更新要等一次渲染，用 ref 才能挡住连点）
  const inFlight = useRef<Set<"docker">>(new Set());

  const load = useCallback(async () => {
    // 有数据时搜索/刷新不再闪「加载中…」：旧表留着，新数据到位就换
    setLoading(itemsRef.current.length === 0);
    setError(null);
    try {
      const [list, totals] = await Promise.all([
        api.listServices({ query: debouncedQuery, page: 1, page_size: 100 }),
        api.summary(),
      ]);
      setItems(list.items);
      setTotal(list.total);
      setSummary(totals);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [debouncedQuery]);

  useEffect(() => {
    void load();
  }, [load]);

  // 离开页面时停掉还在轮询的刷新任务，别让后台继续空转
  useEffect(() => {
    const controllers = aborters.current;
    return () => {
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
    };
  }, []);

  // 从详情页点标签跳回来时带上 ?tag=xxx：初次进入按这个标签筛。
  // 用 window.location 读而不是 useSearchParams——后者在静态页要挂 Suspense 边界。
  useEffect(() => {
    const tag = new URLSearchParams(window.location.search).get("tag");
    if (tag) setTagFilter([tag]);
  }, []);

  // 候选标签：后端给的全库词表（不随搜索/分组缩小，筛选栏才选得到别的标签）
  const allTags = useMemo(() => summary?.all_tags ?? [], [summary]);

  // 筛选链：搜索（后端）→ 标签（前端，多选 AND）。列表平铺，不分组。
  const tabItems = useMemo(
    () => items.filter((item) => matchesTags(item.tags, tagFilter)),
    [items, tagFilter],
  );

  // 资源条的刻度上限：取本页同列最大值向上取整到粗步长（条长 = 本页相对占用）
  const scale = useMemo(() => resourceScale(tabItems), [tabItems]);

  // 资源列整列无数据时给列头一个「无数据」信号，别让满屏「—」被误读成 0
  const hasMetrics = useMemo(
    () => tabItems.some((item) => {
      const m = item.metrics_summary;
      return m && (m.mem_p95_bytes != null || m.cpu_median_percent != null);
    }),
    [tabItems],
  );

  // 证书失败行的人话提示只在第一个失败行可见（每行徽章 title 里都有全量信息），
  // 避免同一句在 4 个失败行里逐字重复、把行撑高
  const firstTlsErrorIndex = useMemo(
    () => tabItems.findIndex((item) => item.primary_endpoint?.tls_check_status === "error"),
    [tabItems],
  );

  // 首屏状态摘要：打开页面的第一问是「有东西要管吗」，一行回答（task-web 同款）
  const needsAttention = useMemo(
    () => items.filter((item) => item.primary_endpoint?.tls_check_status === "error").length,
    [items],
  );

  // 证书重查在跑的服务（按钮转圈防连点）
  const [tlsChecking, setTlsChecking] = useState<Set<string>>(() => new Set());
  async function recheckTls(item: ServiceListItem) {
    if (tlsChecking.has(item.id)) return;
    setTlsChecking((prev) => new Set(prev).add(item.id));
    try {
      const job = await api.refresh("tls", item.id);
      const result = await waitForJob(job.id);
      if (result.job) {
        // 文案对齐徽章语言：检查跑完但证书仍不可用 = 「证书检查失败」，
        // 而不是听起来像动作出错的「重查失败」
        const failed = result.job.state === "failed" || result.job.state === "interrupted";
        notify(describeJob("证书检查", result.job), failed ? "error" : "ok");
      }
      await load();
    } catch (caught) {
      notify(caught instanceof ApiError ? caught.message : "证书重查失败", "error");
      await load();
    } finally {
      setTlsChecking((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }

  async function saveTags(tags: string[]) {
    if (!editingTags) return;
    setSavingTags(true);
    try {
      const updated = await api.patchService(editingTags.id, {
        tags,
        revision: editingTags.revision,
      });
      // 就地更新：revision 必须跟着后端返回的走，否则下一次 PATCH 会 409
      setItems((prev) =>
        prev.map((item) =>
          item.id === updated.id
            ? { ...item, tags: updated.tags, revision: updated.revision }
            : item,
        ),
      );
      // 词表也要跟上：新建的标签立刻能出现在筛选栏里
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              all_tags: Array.from(new Set([...prev.all_tags, ...updated.tags])).sort(),
            }
          : prev,
      );
      setEditingTags(null);
      notify("标签已保存");
    } catch (caught) {
      notify(caught instanceof ApiError ? caught.message : "保存标签失败", "error");
    } finally {
      setSavingTags(false);
    }
  }

  function startEditInfo(item: ServiceListItem) {
    setEditingInfo(item);
  }

  function cancelEditInfo() {
    setEditingInfo(null);
  }

  async function saveInfo(values: {
    name: string;
    description: string;
    url: string | null;
    repo: { owner: string; repo: string } | null;
    installedTagNote: string;
  }) {
    if (!editingInfo) return;
    setSavingInfo(true);
    try {
      const updated = await api.patchService(editingInfo.id, {
        name: values.name,
        description: values.description,
        revision: editingInfo.revision,
      });
      // 就地更新：revision 用后端返回值覆盖，否则下一次 PATCH 会 409
      setItems((prev) =>
        prev.map((item) =>
          item.id === updated.id
            ? {
                ...item,
                name: updated.name,
                description: updated.description,
                revision: updated.revision,
              }
            : item,
        ),
      );
      // 还没登记过主入口的话，这次顺手登记一个（填了就纳入 URL / 证书检查）
      if (values.url) {
        await api.upsertPrimaryEndpoint(editingInfo.id, values.url);
      }
      // 源码仓库：填了就登记（含当前版本备注），清空就解绑
      const previous = editingInfo.status.release_info;
      let repoChanged = false;
      if (values.repo) {
        const same =
          previous &&
          previous.owner === values.repo.owner &&
          previous.repo === values.repo.repo &&
          previous.installed_tag_note === values.installedTagNote;
        if (!same) {
          await api.setReleaseSource(editingInfo.id, {
            owner: values.repo.owner,
            repo: values.repo.repo,
            installed_tag_note: values.installedTagNote,
          });
          repoChanged = true;
        }
      } else if (previous) {
        await api.deleteReleaseSource(editingInfo.id);
        repoChanged = true;
      }
      cancelEditInfo();
      notify(values.url ? "已保存，主入口已登记" : "已保存");
      await load();
      if (values.url) {
        // 触发一次该服务的证书检查，别让用户干等下一轮定时
        try {
          await api.refresh("tls", editingInfo.id);
        } catch {
          // 检查提交失败不影响保存结果
        }
      }
      if (repoChanged) {
        // 仓库刚登记/解绑：立即跑一次 release 检查，版本列马上有数
        try {
          await api.refresh("releases", editingInfo.id);
        } catch {
          // 检查提交失败不影响保存结果
        }
      }
    } catch (caught) {
      notify(caught instanceof ApiError ? caught.message : "保存失败", "error");
    } finally {
      setSavingInfo(false);
    }
  }

  // 移除是两步：点「移除」先出确认行（写明后果），点「确认移除」才真删
  async function confirmRemoveService(item: ServiceListItem) {
    setConfirmRemove(null);
    try {
      await api.deleteService(item.id);
      notify("已移除");
      await load();
    } catch (caught) {
      notify(caught instanceof ApiError ? caught.message : "移除失败", "error");
    }
  }

  async function refresh(kind: "docker") {
    if (inFlight.current.has(kind)) return;
    const label = "容器扫描";
    inFlight.current.add(kind);
    setPending((prev) => ({ ...prev, [kind]: true }));
    const controller = new AbortController();
    aborters.current.add(controller);
    try {
      const job = await api.refresh(kind);
      if (controller.signal.aborted) return;
      notify(
        job.deduplicated
          ? "已有同类型任务在跑，复用现有任务"
          : `已提交${label}任务`,
      );
      // 任务在后台跑，轮询到终态再刷新列表——固定等 3 秒会漏掉慢任务的结果。
      const result = await waitForJob(job.id, { signal: controller.signal });
      if (result.aborted) return;
      if (result.timedOut) {
        notify(`${label}还没跑完，仍在后台执行，稍后再看`);
      } else if (result.job) {
        const failed =
          result.job.state === "failed" ||
          result.job.state === "partial_failed" ||
          result.job.state === "interrupted";
        notify(describeJob(label, result.job), failed ? "error" : "ok");
      }
      await load();
    } catch (caught) {
      if (!controller.signal.aborted) {
        notify(caught instanceof ApiError ? caught.message : `${label}失败`, "error");
      }
    } finally {
      aborters.current.delete(controller);
      inFlight.current.delete(kind);
      setPending((prev) => ({ ...prev, [kind]: false }));
    }
  }

  return (
    <>
      <h1>服务</h1>
      <p className="lead">台账与运行状态。</p>

      {summary ? (
        <div className="kpi-row">
          <div className="kpi" title="台账里的服务条目总数">
            <div className="num">{summary.services}</div>
            <div className="lbl">业务服务</div>
          </div>
          <div className="kpi" title="上次成功扫描观测到的容器总数">
            <div className="num">{summary.docker_components}</div>
            <div className="lbl">容器</div>
          </div>
          <div className="kpi" title="台账条目里关联到容器的组件总数">
            <div className="num">{summary.components}</div>
            <div className="lbl">已关联组件</div>
          </div>
          <Link
            className="kpi kpi-link"
            href="/discovery?bound=unbound"
            title="扫描到但还没关联到台账的容器（不含已标记忽略的），点进去导入"
          >
            <div
              className="num"
              style={{
                color:
                  summary.unregistered_components - summary.ignored_components > 0
                    ? "var(--warn)"
                    : undefined,
              }}
            >
              {summary.unregistered_components - summary.ignored_components}
            </div>
            <div className="lbl">未入账 →</div>
          </Link>
        </div>
      ) : null}

      {summary ? (
        <div className="status-line" role="status">
          <span className="item neutral">
            台账 <b>{summary.services}</b> 项
          </span>
          {/* 需关注项独立于 Docker 可用性：证书检查结果是台账数据，断连时照样可见 */}
          <span
            className={`item${needsAttention > 0 ? " alert" : " ok"}`}
            title={
              needsAttention > 0
                ? "主入口证书检查失败的服务数：点开该行看人话原因，或点「重查」重试"
                : "所有已检查的主入口证书都正常"
            }
          >
            <i
              className="dot"
              style={{ background: needsAttention > 0 ? "#dc2626" : "#16a34a" }}
            />
            需关注 <b>{needsAttention}</b>
          </span>
          {summary.docker_available ? null : (
            <span
              className="item neutral"
              title="本机连不上 Docker：容器数与资源是上次成功扫描的缓存，点「扫描容器」重试"
            >
              容器为缓存（Docker 未连通）
            </span>
          )}
          {summary.unregistered_components - summary.ignored_components > 0 ? (
            <span className="item neutral">
              未入账 <b>{summary.unregistered_components - summary.ignored_components}</b> 待导入 →
            </span>
          ) : null}
        </div>
      ) : null}

      {summary && !summary.docker_available ? (
        <DockerNotice error={summary.docker_error} />
      ) : null}

      <div className="card tight">
        <div className="btn-row spread">
          <input
            ref={searchRef}
            type="search"
            placeholder="搜索名称、用途、标签、域名、端口、路径（按 / 聚焦）"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="搜索服务"
            className="toolbar-search"
          />
          <div className="scan-group">
            {summary ? (
              <span className="scan-caption">
                {summary.docker_last_success_at
                  ? `上次扫描 ${formatClock(summary.docker_last_success_at)}`
                  : "上次扫描从未"}
                {summary.checker_heartbeat
                  ? ` · 心跳 ${formatClock(summary.checker_heartbeat)}`
                  : " · 心跳从未"}
              </span>
            ) : null}
            <button
              className="btn primary"
              type="button"
              disabled={pending.docker}
              aria-busy={pending.docker}
              onClick={() => void refresh("docker")}
            >
              {pending.docker ? (
                <>
                  <Spinner />
                  扫描中…
                </>
              ) : (
                "扫描容器"
              )}
            </button>
          </div>
        </div>

        <TagFilterBar allTags={allTags} selected={tagFilter} onChange={setTagFilter} />
      </div>

      {error ? <p className="notice bad">{error}</p> : null}

      {loading ? (
        <p className="muted">加载中…</p>
      ) : tabItems.length === 0 ? (
        <div className="card">
          <p>
            {query
              ? "没有匹配的服务。"
              : tagFilter.length > 0
                ? `没有同时具备这些标签的服务（${tagFilter.join("、")}）。`
                : items.length === 0
                  ? "台账还是空的。到「容器」从运行中的容器建立台账条目。"
                  : "没有匹配的服务。"}
          </p>
          <div className="btn-row">
            {query || tagFilter.length > 0 ? (
              <button
                className="btn"
                type="button"
                onClick={() => {
                  setQuery("");
                  setTagFilter([]);
                }}
              >
                清除筛选
              </button>
            ) : null}
            {items.length === 0 ? (
              <Link className="btn" href="/discovery">
                去容器页
              </Link>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="table-scroll">
          <table className="cols-fit">
            <thead>
              <tr>
                <th className="mcol-service">服务</th>
                <th className="mcol-entry">主入口</th>
                <th className="mcol-port">端口</th>
                <th className="mcol-run">运行</th>
                <th className="mcol-health">健康</th>
                <th
                  className="mcol-metrics"
                  title={
                    hasMetrics
                      ? "内存 P95 合计（条长按本页最大值缩放）、CPU 中位数（占单核）"
                      : "内存 P95 合计（条长按本页最大值缩放）、CPU 中位数（占单核）；当前全部无数据（Docker 断连或无采样）"
                  }
                >
                  资源（近 15 分钟）{hasMetrics ? "" : " · 无数据"}
                </th>
                <th className="mcol-cert">证书</th>
                <th className="mcol-ver">版本</th>
                <th className="mcol-actions">操作</th>
              </tr>
            </thead>
            <tbody>
              {tabItems.map((item) => (
                <tr key={item.id} data-service-id={item.id}>
                  <td>
                    <span className="service-name">{item.name}</span>
                    {item.description ? (
                      <div className="small truncate">{item.description}</div>
                    ) : null}
                    <div className="tag-row" style={{ marginTop: 2 }}>
                      {item.tags.map((tag) => (
                        <TagBadge
                          key={tag}
                          tag={tag}
                          active={tagFilter.includes(tag)}
                          className="in-row"
                          title={tagFilter.includes(tag) ? `点击取消筛选「${tag}」` : `点击只看带「${tag}」的服务`}
                          onClick={() =>
                            setTagFilter((prev) =>
                              prev.includes(tag)
                                ? prev.filter((item) => item !== tag)
                                : [...prev, tag],
                            )
                          }
                        />
                      ))}
                      <button
                        type="button"
                        className="tag-add"
                        onClick={() => setEditingTags(item)}
                        aria-label={`编辑 ${item.name} 的标签`}
                      >
                        ＋标签
                      </button>
                      {item.status.release_info ? (
                        <SafeLink
                          href={`https://github.com/${item.status.release_info.owner}/${item.status.release_info.repo}`}
                          className="btn btn-mini"
                        >
                          源码
                        </SafeLink>
                      ) : null}
                    </div>
                  </td>
                  <td>
                    {item.primary_endpoint ? (
                      <SafeLink
                        href={item.primary_endpoint.url}
                        className="mono entry-url"
                        title={item.primary_endpoint.url}
                      >
                        {item.primary_endpoint.url}
                      </SafeLink>
                    ) : (
                      <span className="muted small">无对外入口</span>
                    )}
                  </td>
                  <td className="mono">
                    {item.primary_endpoint?.server_port ?? "—"}
                  </td>
                  <td>
                    <StateBadge tone={RUNTIME[item.status.runtime]} />
                    <div className="small muted">{item.component_count} 个组件</div>
                  </td>
                  <td>
                    <StateBadge tone={HEALTH[item.status.health]} />
                  </td>
                  <td>
                    <ResourceCell metrics={item.metrics_summary} scale={scale} />
                  </td>
                  <td>
                    {item.primary_endpoint?.tls_check ? (
                      item.primary_endpoint.tls_check_status === "error" ? (
                        <>
                          {/* 检查失败：徽章 + 重查；原始报错只在 title 里给，
                              人话提示只在第一个失败行可见（每行 title 都有全量信息） */}
                          <StateBadge
                            tone={{
                              tone: "warn",
                              label: "检查失败",
                              hint: [
                                "证书检查失败",
                                tlsErrorHint(item.primary_endpoint.tls_check_error),
                                item.primary_endpoint.tls_check_error
                                  ? `原始报错：${item.primary_endpoint.tls_check_error}`
                                  : null,
                              ].filter(Boolean).join("；"),
                            }}
                          />
                          <button
                            className="btn btn-mini"
                            type="button"
                            onClick={() => void recheckTls(item)}
                            disabled={tlsChecking.has(item.id)}
                            aria-busy={tlsChecking.has(item.id)}
                            title="重新检查这个入口的证书"
                          >
                            {tlsChecking.has(item.id) ? <Spinner /> : "重查"}
                          </button>
                          {firstTlsErrorIndex >= 0 &&
                          item.id === tabItems[firstTlsErrorIndex].id &&
                          tlsErrorHint(item.primary_endpoint.tls_check_error) ? (
                            <div className="small muted">
                              {tlsErrorHint(item.primary_endpoint.tls_check_error)}
                            </div>
                          ) : null}
                        </>
                      ) : item.primary_endpoint.tls_check_status === "success" ? (
                        <>
                          <StateBadge
                            tone={tlsTone(
                              (item.primary_endpoint.tls_state ?? "unknown") as never,
                              item.primary_endpoint.tls_invalid_reason,
                            )}
                          />
                          {item.primary_endpoint.tls_days_remaining !== null &&
                          item.primary_endpoint.tls_days_remaining >= 0 ? (
                            <div className="small muted" title="距离证书过期还剩的天数">
                              {item.primary_endpoint.tls_days_remaining} 天
                            </div>
                          ) : null}
                          {item.primary_endpoint.tls_days_remaining !== null &&
                          item.primary_endpoint.tls_days_remaining < 0 &&
                          item.primary_endpoint.tls_not_after ? (
                            <div className="small muted" title="证书过期日期">
                              {item.primary_endpoint.tls_not_after.slice(0, 10)}
                            </div>
                          ) : null}
                          {item.primary_endpoint.tls_invalid_reason ? (
                            <div className="small muted">
                              {tlsInvalidReason(item.primary_endpoint.tls_invalid_reason)}
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <span className="muted small">未检查</span>
                      )
                    ) : item.primary_endpoint ? (
                      // 不查证书的入口：短标签省宽度，完整原因放 title
                      <span
                        className="muted small"
                        title={tlsNotApplicableReason(item.primary_endpoint.tls_check_error)}
                      >
                        {tlsNotApplicableLabel(item.primary_endpoint.tls_check_error)}
                      </span>
                    ) : (
                      <span className="muted small">—</span>
                    )}
                  </td>
                  <td>
                    {(() => {
                      const info = item.status.release_info;
                      // 有仓库：当前 → 最新（落后标黄）；没仓库：只显示镜像识别到的版本
                      const current = info?.current_version ?? item.status.image_version;
                      if (!current && !info) return <span className="muted small">—</span>;
                      // 镜像 label 与 GitHub tag 的 v 前缀习惯不同（6.18.0 vs v6.18.0），比较前归一化
                      const norm = (v: string) => v.replace(/^v/i, "");
                      const behind =
                        info?.latest_version != null &&
                        info.current_version != null &&
                        norm(info.current_version) !== norm(info.latest_version);
                      // 当前版本未知时没法比较，不能标「最新」，只能标「未同步」
                      const comparable = info?.current_version != null;
                      return (
                        <div className="badge-stack">
                          <span className="mono small">{current ?? "—"}</span>
                          {behind ? (
                            <>
                              <span className="mono small">→ {info.latest_version}</span>
                              <span
                                className="badge warn"
                                title={`当前 ${info.current_version}，仓库最新 ${info.latest_version}`}
                              >
                                有更新
                              </span>
                            </>
                          ) : info?.latest_version && comparable ? (
                            <span
                              className="badge ok"
                              title={`与仓库最新版本一致（${info.latest_version}）`}
                            >
                              最新
                            </span>
                          ) : info ? (
                            <span
                              className="badge muted"
                              title="已登记仓库，但还没拿到可比对的版本号"
                            >
                              未同步
                            </span>
                          ) : null}
                        </div>
                      );
                    })()}
                  </td>
                  <td>
                    <div className="row-actions">
                      {confirmRemove === item.id ? (
                        <>
                          <button
                            className="btn btn-mini danger"
                            type="button"
                            title="只删除本应用的记录与关联，运行中的容器不受影响"
                            onClick={() => void confirmRemoveService(item)}
                          >
                            确认移除
                          </button>
                          <button
                            className="btn btn-mini"
                            type="button"
                            onClick={() => setConfirmRemove(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            className="btn btn-mini"
                            type="button"
                            onClick={() => startEditInfo(item)}
                            aria-label={`编辑「${item.name}」`}
                          >
                            编辑
                          </button>
                          <button
                            className="btn btn-mini danger"
                            type="button"
                            onClick={() => setConfirmRemove(item.id)}
                            title="从台账移除：只删除本应用的记录与关联，运行中的容器不受影响"
                            aria-label={`从台账移除「${item.name}」`}
                          >
                            移除
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="small muted">
        共 {total} 个服务，当前显示 {tabItems.length} 个
        {tagFilter.length > 0 ? `（标签筛选：${tagFilter.join("、")}）` : ""}
      </p>
      {editingInfo ? (
        <ServiceInfoEditor
          title={editingInfo.name}
          name={editingInfo.name}
          description={editingInfo.description}
          endpointUrl={editingInfo.primary_endpoint?.url ?? null}
          releaseOwner={editingInfo.status.release_info?.owner ?? null}
          releaseRepo={editingInfo.status.release_info?.repo ?? null}
          installedTagNote={editingInfo.status.release_info?.installed_tag_note ?? ""}
          busy={savingInfo}
          onSave={(values) => void saveInfo(values)}
          onClose={cancelEditInfo}
        />
      ) : null}
      {editingTags ? (
        <TagEditor
          title={editingTags.name}
          tags={editingTags.tags}
          allTags={allTags}
          busy={savingTags}
          onSave={(tags) => void saveTags(tags)}
          onClose={() => setEditingTags(null)}
        />
      ) : null}
      <Toast message={toast} kind={toastKind} onDismiss={() => setToast(null)} />
    </>
  );
}
