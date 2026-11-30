// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
import type { NextConfig } from "next";

const isExport = process.env.BUILD_EXPORT === "1";

const nextConfig: NextConfig = {
  output: isExport ? "export" : "standalone",
  basePath: "/douyin",
  images: { unoptimized: true },
  reactStrictMode: true,
};

export default nextConfig;
