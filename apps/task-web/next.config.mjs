// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
const backend = process.env.TASK_WEB_API_ORIGIN || "http://localhost:8101";
const isExport = process.env.BUILD_EXPORT === "1";

const nextConfig = {
  // Windows 本机无 symlink 特权时用 TASK_WEB_NO_STANDALONE=1 跳过 standalone
  output: isExport ? "export" : (process.env.TASK_WEB_NO_STANDALONE ? undefined : "standalone"),
  basePath: "/tasks",
  images: { unoptimized: true },
  ...(isExport
    ? {}
    : {
        async rewrites() {
          return [{ source: "/api/task-web/:path*", destination: `${backend}/api/:path*`, basePath: false }];
        },
      }),
};

export default nextConfig;
