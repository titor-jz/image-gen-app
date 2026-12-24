/**
 * 香蕉透明背景探测：把结果位图缩到长边 ≤512，再统计 alpha<250 的像素占比。
 * 纯测量函数，不写 store；缺 API 时返回 null，不抛错。
 */
export type AlphaMeasurement = { width: number; height: number; transparentRatio: number };

export type AlphaDeps = {
  createImageBitmap?: typeof createImageBitmap;
  makeCanvas?: (w: number, h: number) => {
    getContext(id: "2d"): {
      drawImage(...a: unknown[]): void;
      getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
    } | null;
  };
};

type AlphaCanvas = ReturnType<NonNullable<AlphaDeps["makeCanvas"]>>;
type AlphaContext = NonNullable<ReturnType<AlphaCanvas["getContext"]>>;

const MAX_EDGE = 512;

function defaultMakeCanvas(w: number, h: number): AlphaCanvas {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return canvas as unknown as AlphaCanvas;
}

function resolveCreateImageBitmap(deps: AlphaDeps): typeof createImageBitmap | undefined {
  if (deps.createImageBitmap) return deps.createImageBitmap;
  if (typeof createImageBitmap === "function") return createImageBitmap.bind(globalThis);
  return undefined;
}

function resolveMakeCanvas(deps: AlphaDeps): AlphaDeps["makeCanvas"] | undefined {
  if (deps.makeCanvas) return deps.makeCanvas;
  if (typeof document !== "undefined") return defaultMakeCanvas;
  return undefined;
}

export async function measureAlpha(
  blob: Blob,
  mime: string,
  deps: AlphaDeps = {}
): Promise<AlphaMeasurement | null> {
  const normalized = mime.split(";")[0].trim().toLowerCase();
  if (!normalized.startsWith("image/") || normalized === "image/svg+xml") return null;

  const createBitmap = resolveCreateImageBitmap(deps);
  const makeCanvas = resolveMakeCanvas(deps);
  if (!createBitmap || !makeCanvas) return null;

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createBitmap(blob);
    const width = bitmap.width;
    const height = bitmap.height;
    if (!width || !height) return null;

    const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    const canvas = makeCanvas(targetWidth, targetHeight);
    const context = canvas.getContext("2d") as AlphaContext | null;
    if (!context) return null;

    context.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
    const { data } = context.getImageData(0, 0, targetWidth, targetHeight);
    const totalPixels = Math.floor(data.length / 4);
    if (totalPixels <= 0) return { width, height, transparentRatio: 0 };
    let transparent = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 250) transparent += 1;
    }
    return { width, height, transparentRatio: transparent / totalPixels };
  } catch {
    return null;
  } finally {
    try {
      bitmap?.close();
    } catch {
      /* close 失败不影响测量结果。 */
    }
  }
}
