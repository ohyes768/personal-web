// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
const backend = process.env.KIDS_BACKEND_URL || "http://localhost:8098";
const isExport = process.env.BUILD_EXPORT === "1";

const nextConfig = {
  output: isExport ? "export" : "standalone",
  basePath: "/kids",
  images: { unoptimized: true },
  ...(isExport
    ? {}
    : {
        async rewrites() {
          return [{ source: "/api/kids/:path*", destination: `${backend}/api/:path*`, basePath: false }];
        },
      }),
};

export default nextConfig;
