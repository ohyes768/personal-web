const backend = process.env.INDEX_TRENDS_API_ORIGIN || "http://localhost:8100";

// BUILD_EXPORT=1 → 纯静态导出（给共享 nginx 容器 serve，免独立 Next server）；
// 默认仍为 standalone，保持旧部署方式不变，可随时回滚。
const isExport = process.env.BUILD_EXPORT === "1";

const nextConfig = {
  output: isExport ? "export" : "standalone",
  basePath: "/index-trends",
  images: { unoptimized: true },
  // export 模式不支持 rewrites；生产由外部 nginx 直转后端，rewrites 仅本地 dev 用
  ...(isExport
    ? {}
    : {
        async rewrites() {
          return [
            {
              source: "/api/index-trends/:path*",
              destination: `${backend}/api/:path*`,
              basePath: false,
            },
          ];
        },
      }),
};

export default nextConfig;
