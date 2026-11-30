// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
const backend = process.env.SERVICE_MANAGER_API_ORIGIN || "http://localhost:8102";
const isExport = process.env.BUILD_EXPORT === "1";

const nextConfig = {
  // Windows 本机无 symlink 特权时用 SERVICE_MANAGER_NO_STANDALONE=1 跳过
  output: isExport ? "export" : (process.env.SERVICE_MANAGER_NO_STANDALONE ? undefined : "standalone"),
  basePath: "/services",
  images: { unoptimized: true },
  ...(isExport
    ? {}
    : {
        async rewrites() {
          return [{ source: "/api/services/:path*", destination: `${backend}/api/:path*`, basePath: false }];
        },
      }),
};

export default nextConfig;
