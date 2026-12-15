/**
 * 按魔数嗅探图片 MIME。
 *
 * 上游可能返回 PNG / JPEG / WebP / GIF，SVG 模式下还会返回 `<svg>` XML 文本。
 * 写死 `image/png` 会让下载后缀、透明通道检测和结果卡角标一起出错。
 * 仅供服务端使用（依赖 Buffer）。
 */
export function sniffImageMime(b64: string): string {
  const bytes = Buffer.from(b64.slice(0, 512), "base64").subarray(0, 12);
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif"; // "GIF8"
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) return "image/png";
  if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x3c) {
    // 文本类：SVG（<?xml… 或 <svg… 开头）
    const head = Buffer.from(b64.slice(0, 1024), "base64").subarray(0, 256).toString("latin1");
    if (head.includes("<svg") || head.includes("<?xml")) return "image/svg+xml";
  }
  return "image/png";
}
