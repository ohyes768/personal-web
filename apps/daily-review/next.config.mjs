// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
const backend = process.env.DAILY_REVIEW_API_ORIGIN || "http://127.0.0.1:8103";

const isExport = process.env.BUILD_EXPORT === "1";

const nextConfig = {
  output: isExport ? "export" : "standalone",
  basePath: "/review",
  images: { unoptimized: true },
  // rewrites 仅本地 dev 用；export 模式不支持，生产由外部 nginx 直转后端
  ...(isExport ? {} : {
    async rewrites() {
      return [{ source: "/api/:path*", destination: `${backend}/api/review/:path*` }];
    },
  }),
};

export default nextConfig;
