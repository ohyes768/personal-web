"use client";

/** 端口（/resources）：只保留**端口**视图。

 * 域名与证书视图已下线——它们的数据源是服务台账里的「入口」，而入口维护
 * 已随详情页一起下线（见 .trellis/spec/apps/service-manager/frontend/index.md）。
 * 后端对应接口仍在，只是不再有界面入口。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { DockerNotice } from "@/components/DockerNotice";
import { api, ApiError, type PortOverviewResponse } from "@/lib/api";
import { portKindLabelFor, portText } from "@/lib/status";
import { usePageShortcuts } from "@/hooks/usePageShortcuts";

export default function ResourcesPage() {
  return <ResourcesView />;
}

function ResourcesView() {
  const [query, setQuery] = useState("");
  const [onlyRegistered, setOnlyRegistered] = useState(false);
  const [ports, setPorts] = useState<PortOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 键盘加速器：/ 聚焦搜索，Esc 清空搜索并取消「仅已登记服务」
  const searchRef = useRef<HTMLInputElement>(null);
  usePageShortcuts({
    searchRef,
    onEscape: () => {
      setQuery("");
      setOnlyRegistered(false);
    },
  });

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setPorts(await api.ports({ only_registered: onlyRegistered, query }));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [query, onlyRegistered]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <h1>端口</h1>
      <p className="lead">端口占用与重叠。</p>

      <div className="card tight">
        <div className="btn-row">
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索主机、端口、服务（按 / 聚焦）"
            aria-label="搜索端口"
            className="toolbar-search"
          />
          <label className="small" style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={onlyRegistered}
              onChange={(event) => setOnlyRegistered(event.target.checked)}
            />
            仅已登记服务
          </label>
        </div>
      </div>

      {error ? <p className="notice bad">{error}</p> : null}

      {loading && !ports ? <p className="muted">加载中…</p> : null}

      {ports ? (
        <>
          {!ports.docker_available ? (
            <DockerNotice error={ports.docker_error} />
          ) : null}
          <div className="status-line" role="status">
            <span className="item neutral">
              端口记录 <b>{ports.items.length}</b>
            </span>
            <span
              className={`item${ports.overlaps.length > 0 ? " alert" : " ok"}`}
              title={
                ports.overlaps.length > 0
                  ? "检测到可能绑到同一主机的重叠端口：见下方提示，需人工核查"
                  : "没有检测到同主机的重叠端口"
              }
            >
              <i
                className="dot"
                style={{ background: ports.overlaps.length > 0 ? "#dc2626" : "#16a34a" }}
              />
              重叠 <b>{ports.overlaps.length}</b>
            </span>
          </div>
          <div className="notice info">
            <span>{ports.scope_note}</span>
          </div>
          {ports.overlaps.length ? (
            <div className="notice">
              <div>
                <strong>潜在端口重叠（需人工核查）</strong>
                <ul className="small" style={{ margin: "6px 0 0 16px", padding: 0 }}>
                  {ports.overlaps.map((pair) => (
                    <li key={`${pair.left}-${pair.right}`} className="mono">
                      {pair.left} ↔ {pair.right}
                    </li>
                  ))}
                </ul>
                <p className="small" style={{ margin: "6px 0 0" }}>
                  仅同主机、同协议、同地址族且绑定 IP 重叠时提示；不代表 Docker 已成功运行冲突绑定。
                </p>
              </div>
            </div>
          ) : null}
          {ports.items.length === 0 ? (
            <p className="muted">没有端口记录。</p>
          ) : (
            <div className="table-scroll">
              <table className="cols-fit">
                <thead>
                  <tr>
                    <th className="pcol-port">端口</th>
                    <th className="pcol-kind">类型</th>
                    <th className="pcol-container">容器</th>
                    <th className="pcol-service">服务</th>
                    <th className="pcol-origin">来源</th>
                  </tr>
                </thead>
                <tbody>
                  {ports.items.map((row, index) => (
                    <tr key={`${row.source_key}-${row.host_port}-${row.container_port}-${index}`}>
                      <td className="mono">{portText(row)}</td>
                      <td className="small">
                        {portKindLabelFor(row.kind, row.host_port, row.network_mode)}
                      </td>
                      <td className="small">
                        {row.container_name || "—"}
                        {row.project ? <div className="muted">{row.project}</div> : null}
                      </td>
                      <td className="small">
                        {row.service_name ? (
                          <span>{row.service_name}</span>
                        ) : (
                          <span className="muted">未登记</span>
                        )}
                      </td>
                      <td className="small">
                        {row.origin === "manual" ? "人工" : "Docker"}
                        {row.note ? <div className="muted">{row.note}</div> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : null}
    </>
  );
}
