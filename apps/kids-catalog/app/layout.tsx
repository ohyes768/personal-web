import "./globals.css";

export const metadata = {
  title: "宝宝音频库 · 0–1岁",
  description: "月度榜单精选与手动导入的 0–1 岁音频合集，下载后按编号交付给 NAS 音频设备。",
  icons: {icon: "/kids/icon.svg"},
};

export default function Layout({children}:{children:React.ReactNode}){return <html lang="zh-CN"><body>{children}</body></html>}
