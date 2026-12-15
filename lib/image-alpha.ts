/**
 * 客户端透明像素检测：结果卡/查看器要铺棋盘格，先确认图里真的存在 alpha 通道像素。
 *
 * 只用于 PNG/WebP，且只采样 64×64 缩略（4K 原图逐像素读太吃内存）。
 * 透明背景类图片的透明区域远大于采样粒度，不会被漏掉；检测失败一律当不透明，
 * 宁可少铺棋盘格，也不要给不透明的图打「透明」标。
 */
export async function imageHasAlphaFromB64(
  b64: string,
  mime: string
): Promise<boolean> {
  if (mime !== "image/png" && mime !== "image/webp") return false;
  if (typeof document === "undefined" || typeof createImageBitmap !== "function") {
    return false;
  }

  try {
    const blob = await (await fetch(`data:${mime};base64,${b64}`)).blob();
    const bitmap = await createImageBitmap(blob);
    const width = Math.max(1, Math.min(64, bitmap.width));
    const height = Math.max(1, Math.min(64, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      bitmap.close();
      return false;
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, width, height);
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 255) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** 棋盘格底：透明图放在纯色底上会看不出透明，结果卡/查看器共用同一份 CSS */
export const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundColor: "#fff",
  backgroundImage:
    "linear-gradient(45deg, #d9d9d9 25%, transparent 25%, transparent 75%, #d9d9d9 75%), linear-gradient(45deg, #d9d9d9 25%, transparent 25%, transparent 75%, #d9d9d9 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 8px 8px",
};
