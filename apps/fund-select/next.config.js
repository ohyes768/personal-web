// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
const isExport = process.env.BUILD_EXPORT === "1";
/** @type {import('next').NextConfig} */
const nextConfig = {
  output: isExport ? "export" : "standalone",
  basePath: "/funds",
  images: { unoptimized: true },
};
module.exports = nextConfig;
