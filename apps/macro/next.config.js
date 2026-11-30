// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
const isExport = process.env.BUILD_EXPORT === "1";
/** @type {import('next').NextConfig} */
const nextConfig = {
  output: isExport ? "export" : "standalone",
  basePath: "/macro",
  images: { unoptimized: true },
  // rewrites 仅本地 dev 用；export 模式不支持，生产由外部 nginx 直转后端
  ...(isExport
    ? {}
    : {
        async rewrites() {
          return [
            {
              source: "/api/macro/:path*",
              destination: `${process.env.MACRO_API_ORIGIN || "http://localhost:8094"}/api/:path*`,
              basePath: false,
            },
          ];
        },
      }),
};
module.exports = nextConfig;
