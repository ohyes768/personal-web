// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
const isExport = process.env.BUILD_EXPORT === "1";
/** @type {import('next').NextConfig} */
const nextConfig = {
  output: isExport ? "export" : "standalone",
  basePath: "/map",
  images: { unoptimized: true },
  // dev 时浏览器经 127.0.0.1:3007 访问, HMR WebSocket 同源判定为跨域会被拦,
  // 拦掉后 hydration 挂起、useEffect 不执行(整页卡"加载中"), 白名单放行
  allowedDevOrigins: ["127.0.0.1", "localhost", "198.18.0.1"],
  ...(isExport
    ? {}
    : {
        async rewrites() {
          return [
            {
              source: "/api/map/:path*",
              destination: `${process.env.HOUSING_API_ORIGIN || "http://localhost:8096"}/api/:path*`,
              basePath: false,
            },
          ];
        },
      }),
};
module.exports = nextConfig;
