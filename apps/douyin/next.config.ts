// BUILD_EXPORT=1 → 纯静态导出（共享 nginx serve）；默认 standalone，可回滚
import type { NextConfig } from "next";

const isExport = process.env.BUILD_EXPORT === "1";

// 本地 dev 代理：把前端 /douyin/api/* 请求转发到本机后端（镜像 nginx/web.conf 的
// `rewrite ^/api/douyin/(.*)$ /api/$1` 剥前缀规则；/api/aweme/* 生产直达后端，
// dev 同样转发）。后端地址走 DOUYIN_API_PROXY 环境变量，默认 http://localhost:8093。
// 静态导出时不挂 rewrites（export 不支持），生产由 nginx 处理，此处不影响产物。
const DOUYIN_API_PROXY = process.env.DOUYIN_API_PROXY || "http://localhost:8093";

const nextConfig: NextConfig = {
  output: isExport ? "export" : "standalone",
  basePath: "/douyin",
  images: { unoptimized: true },
  reactStrictMode: true,
  ...(isExport
    ? {}
    : {
        async rewrites() {
          return [
            {
              source: "/api/douyin/:path*",
              destination: `${DOUYIN_API_PROXY}/api/:path*`,
            },
            {
              source: "/api/aweme/:path*",
              destination: `${DOUYIN_API_PROXY}/api/aweme/:path*`,
            },
            {
              source: "/api/process/:path*",
              destination: `${DOUYIN_API_PROXY}/api/process/:path*`,
            },
          ];
        },
      }),
};

export default nextConfig;
