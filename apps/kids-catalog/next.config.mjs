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
          return [
            { source: "/api/kids/:path*", destination: `${backend}/api/:path*`, basePath: false },
            // 浏览器播放：生产由 nginx /kids-audio/ 直接服务音乐目录；
            // dev 模式重写到后端 /audio/ 路由（FileResponse，支持 Range）。
            { source: "/kids-audio/:path*", destination: `${backend}/audio/:path*`, basePath: false },
          ];
        },
      }),
};

export default nextConfig;
