import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    // OpenNext/Cloudflare 构建产物
    ".open-next/**",
    "next-env.d.ts",
    // 仅本地资产：不入库，也不作为 lint 对象
    ".cf-browser-profile/**",
    "design-demos/**",
    "docs/archify/**",
    "public/shots-tmp/**",
    // 本地智能点选自托管的第三方运行时（原样文件，不属于项目源码）
    "public/smart-select/transformers.min.js",
    "public/smart-select/ort-wasm-simd-threaded.mjs",
    // 临时解包/试跑件（不入库）
    ".tmp-deploy/**",
    // scripts/ 下的构建脚本运行在 Node CommonJS 上下文，
    // 必须使用 require()，ESM 规则 @typescript-eslint/no-require-imports 不适用
    "scripts/**",
    // SDD 本地台账/审查草稿/暂存 WIP（不入库，见 .gitignore），不作为产品代码 lint
    ".superpowers/**",
  ]),
]);

export default eslintConfig;
