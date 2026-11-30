import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({
  baseDirectory: dirname(fileURLToPath(import.meta.url)),
});

const config = [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    rules: {
      // 项目前端契约要求「← 返回首页」用原生 <a href="/">：Next Link 会自动
      // 拼 basePath，指向 /services 而不是站点根。这里按契约放行该规则。
      "@next/next/no-html-link-for-pages": "off",
    },
  },
  // out/ 是静态导出产物（BUILD_EXPORT=1 时生成），不是源码，别参与检查
  { ignores: [".next/**", "out/**", "node_modules/**", "next-env.d.ts"] },
];

export default config;
