// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
const isExport = process.env.BUILD_EXPORT === "1";
/** @type {import('next').NextConfig} */
const nextConfig = {
  output: isExport ? "export" : "standalone",
  basePath: "/funds",
  images: { unoptimized: true },
  // rewrites 仅本地 dev 用；export 模式不支持，生产由 nginx 直转后端
  ...(isExport
    ? {}
    : {
        async rewrites() {
          return [
            {
              // 前端 fetch 的是 /funds/api/funds/*（带 basePath 前缀），source 相对 basePath → 全路径匹配
              source: "/api/funds/:path*",
              destination: `${process.env.FUND_SELECT_API_ORIGIN || "http://127.0.0.1:8095"}/api/funds/:path*`,
            },
          ];
        },
      }),
};
module.exports = nextConfig;
