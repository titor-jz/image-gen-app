/**
 * 生成 Capacitor 原生资源（assets/）
 *
 * 与 PWA 图标同源设计：蓝紫渐变 + 白色星芒。
 * - icon-only.png     1024×1024  应用图标（全出血，capacitor-assets 裁切）
 * - splash.png        2732×2732  亮色启动屏（白底 + 渐变星芒）
 * - splash-dark.png   2732×2732  暗色启动屏（深蓝黑底 + 渐变星芒）
 *
 * 同时生成 cap-www/index.html 离线兜底页（唯一来源）。
 * 用法：npm run cap:assets
 * 之后执行：npx cap sync android（或 npx @capacitor/assets generate --android）
 */

const fs = require("fs");
const path = require("path");
const sharp = require("sharp");

const GRAD_DEFS =
  '<defs><linearGradient id="g" x1="0" y1="1" x2="1" y2="0">' +
  '<stop offset="0" stop-color="#3287ff"/><stop offset="1" stop-color="#9090ff"/>' +
  "</linearGradient></defs>";

const STAR_WHITE =
  '<path d="M256 106 C 273 213 299 239 406 256 C 299 273 273 299 256 406 ' +
  "C 239 299 213 273 106 256 C 213 239 239 213 256 106 Z\" fill=\"#ffffff\"/>" +
  '<circle cx="392" cy="120" r="18" fill="#ffffff" opacity="0.9"/>';

const STAR_GRAD =
  '<path d="M256 146 C 270 226 290 246 370 256 C 290 266 270 286 256 366 ' +
  'C 242 286 222 266 142 256 C 222 246 242 226 256 146 Z" fill="url(#g)"/>' +
  '<circle cx="368" cy="152" r="12" fill="url(#g)"/>';

const ICON_1024 =
  `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 512 512">${GRAD_DEFS}` +
  `<rect width="512" height="512" fill="url(#g)"/>${STAR_WHITE}</svg>`;

const SPLASH_LIGHT =
  `<svg xmlns="http://www.w3.org/2000/svg" width="2732" height="2732" viewBox="0 0 512 512">${GRAD_DEFS}` +
  `<rect width="512" height="512" fill="#ffffff"/>${STAR_GRAD}</svg>`;

const SPLASH_DARK =
  `<svg xmlns="http://www.w3.org/2000/svg" width="2732" height="2732" viewBox="0 0 512 512">${GRAD_DEFS}` +
  `<rect width="512" height="512" fill="#0b121a"/>${STAR_GRAD}</svg>`;

const OFFLINE_HTML = "<!doctype html>\n<html lang=\"zh-CN\">\n  <head>\n    <meta charset=\"utf-8\" />\n    <meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\" />\n    <title>AI 生图</title>\n    <style>\n      * { margin: 0; box-sizing: border-box; }\n      html, body { height: 100%; }\n      body {\n        display: flex; align-items: center; justify-content: center;\n        background: #ffffff; color: #1a1a1a;\n        font-family: system-ui, -apple-system, \"Segoe UI\", sans-serif;\n        text-align: center; padding: 24px;\n      }\n      @media (prefers-color-scheme: dark) {\n        body { background: #0b121a; color: #f4f4f5; }\n      }\n      .box { max-width: 320px; }\n      .logo {\n        width: 88px; height: 88px; margin: 0 auto 20px; border-radius: 20px;\n        background: linear-gradient(135deg, #9090ff, #3287ff);\n        display: flex; align-items: center; justify-content: center;\n      }\n      h1 { font-size: 20px; font-weight: 600; margin-bottom: 8px; }\n      p { font-size: 14px; opacity: 0.7; margin-bottom: 24px; line-height: 1.6; }\n      a.retry {\n        display: inline-block; padding: 12px 40px; border-radius: 999px;\n        background: #3287ff; color: #fff; font-size: 16px; text-decoration: none;\n      }\n      a.retry:active { transform: scale(0.97); }\n    </style>\n  </head>\n  <body>\n    <div class=\"box\">\n      <div class=\"logo\">\n        <svg width=\"52\" height=\"52\" viewBox=\"0 0 512 512\" xmlns=\"http://www.w3.org/2000/svg\">\n          <path\n            d=\"M256 106 C 273 213 299 239 406 256 C 299 273 273 299 256 406 C 239 299 213 273 106 256 C 213 239 239 213 256 106 Z\"\n            fill=\"#ffffff\"\n          />\n        </svg>\n      </div>\n      <h1>AI 生图</h1>\n      <p>网络未连接，无法加载应用。<br />请检查网络后重试；若重试仍失败，请退出应用重新打开。</p>\n      <!-- 必须跳回远程站点：本页是 server.errorPath 的本地兜底页，\n           reload 只会重新加载本页自身，永远出不去（评审 A-3 修复） -->\n      <a class=\"retry\" href=\"https://117.72.16.110:8443\">重试</a>\n    </div>\n  </body>\n</html>\n";

const TARGETS = [
  ["icon-only.png", ICON_1024],
  ["splash.png", SPLASH_LIGHT],
  ["splash-dark.png", SPLASH_DARK],
];

const outDir = path.join(__dirname, "..", "assets");
fs.mkdirSync(outDir, { recursive: true });
const capWwwDir = path.join(__dirname, "..", "cap-www");
fs.mkdirSync(capWwwDir, { recursive: true });
fs.writeFileSync(path.join(capWwwDir, "index.html"), OFFLINE_HTML);
console.log("cap-www/index.html: offline fallback");

(async () => {
  for (const [name, svg] of TARGETS) {
    const out = path.join(outDir, name);
    await sharp(Buffer.from(svg)).png().toFile(out);
    const meta = await sharp(out).metadata();
    console.log(`${name}: ${meta.width}x${meta.height}`);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
