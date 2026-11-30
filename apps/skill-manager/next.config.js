// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
const isExport = process.env.BUILD_EXPORT === "1";
/** @type {import('next').NextConfig} */
const nextConfig = {
  output: isExport ? "export" : "standalone",
  basePath: '/skills',
  images: { unoptimized: true },
  async rewrites() {
          if (process.env.NODE_ENV !== 'development') return [];
          return [
            { source: '/api/export-targets/:path*', destination: 'http://localhost:8097/api/export-targets/:path*', basePath: false },
            { source: '/api/skills/:path*', destination: 'http://localhost:8097/api/skills/:path*', basePath: false },
          ];
        }
};
module.exports = nextConfig;
