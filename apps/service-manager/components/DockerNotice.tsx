"use client";

/** Docker 数据源不可用时的提示条。服务页与容器页共用同一句文案。

 * 正文说人话（连不上 Docker，台账照常可用）；后端原始报错放 title，
 * 需要排查时再去看，不打扰正常浏览。 */
export function DockerNotice({ error }: { error: string | null }) {
  return (
    <div className="notice">
      <span title={error ? `原始报错：${error}` : undefined}>
        本机连不上 Docker，容器信息暂不可读；台账照常可用，运行状态显示上次成功扫描的缓存数据。
      </span>
    </div>
  );
}
