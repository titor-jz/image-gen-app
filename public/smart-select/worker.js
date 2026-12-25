import { AutoProcessor, RawImage, SamModel, env } from "./transformers.min.js";

const MODEL = "Xenova/slimsam-77-uniform";
const CDN_MODELS = "https://cdn.jsdelivr.net/gh/titor-jz/image-gen-app@a42db24/public/models/";
const MAX_MASK_EDGE = 640;
let processor = null;
let model = null;
let loading = null;
let queue = Promise.resolve();
let cache = null;
let lastProgress = -1;

function progress(info) {
  if (typeof info.progress !== "number") return;
  const rounded = Math.max(0, Math.min(100, Math.round(info.progress)));
  if (rounded === lastProgress) return;
  lastProgress = rounded;
  self.postMessage({ type: "progress", progress: rounded, ...(info.file ? { file: info.file } : {}) });
}

function configureModels(remote) {
  env.allowRemoteModels = remote;
  env.allowLocalModels = !remote;
  if (remote) {
    env.remoteHost = CDN_MODELS;
    env.remotePathTemplate = "{model}/";
  } else {
    env.localModelPath = "/models/";
  }
}

async function createSessions() {
  processor = await AutoProcessor.from_pretrained(MODEL, { progress_callback: progress });
  model = await SamModel.from_pretrained(MODEL, { dtype: "q8", device: "wasm", progress_callback: progress });
}

async function load() {
  try {
    env.useBrowserCache = true;
    const wasm = env.backends.onnx.wasm;
    if (!wasm) throw new Error("无法初始化浏览器推理运行时");
    wasm.wasmPaths = { wasm: "/smart-select/ort-wasm-simd-threaded.wasm", mjs: "/smart-select/ort-wasm-simd-threaded.mjs" };
    wasm.numThreads = 1;
    const local = self.location.hostname === "localhost" || self.location.hostname === "127.0.0.1";
    configureModels(!local);
    try {
      await createSessions();
    } catch (remoteError) {
      if (local) throw remoteError;
      processor = null;
      model = null;
      lastProgress = -1;
      configureModels(false);
      await createSessions();
    }
    self.postMessage({ type: "ready" });
    return true;
  } catch (error) {
    self.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

function ensureLoaded() {
  if (model && processor) return Promise.resolve(true);
  loading ??= load();
  return loading;
}

async function select(message) {
  if (!(await ensureLoaded()) || !model || !processor) {
    self.postMessage({ type: "error", requestId: message.requestId, message: "智能点选模型加载失败" });
    return;
  }
  try {
    const point = message.point;
    let inputs;
    let embeddings;
    if (cache && cache.key === message.imageKey) {
      const x = Math.round(Math.min(1, Math.max(0, point.x)) * cache.image.width);
      const y = Math.round(Math.min(1, Math.max(0, point.y)) * cache.image.height);
      inputs = await processor(cache.image, { input_points: [[[x, y]]] });
      embeddings = cache.embeddings;
    } else {
      const image = await RawImage.fromBlob(message.image);
      const x = Math.round(Math.min(1, Math.max(0, point.x)) * image.width);
      const y = Math.round(Math.min(1, Math.max(0, point.y)) * image.height);
      inputs = await processor(image, { input_points: [[[x, y]]] });
      embeddings = await model.get_image_embeddings({ pixel_values: inputs.pixel_values });
      cache = { key: message.imageKey, image, inputs, embeddings };
    }
    const outputs = await model({ pixel_values: inputs.pixel_values, input_points: inputs.input_points, input_labels: inputs.input_labels, ...embeddings });
    const scores = Array.from(outputs.iou_scores.data);
    let best = 0;
    for (let i = 1; i < scores.length; i += 1) if (scores[i] > scores[best]) best = i;
    const selected = outputs.pred_masks.slice(null, null, [best, best + 1], null, null);
    const masks = await processor.post_process_masks(selected, inputs.original_sizes, inputs.reshaped_input_sizes);
    const mask = masks[0];
    const sourceHeight = mask.dims[2];
    const sourceWidth = mask.dims[3];
    const scale = Math.min(1, MAX_MASK_EDGE / Math.max(sourceWidth, sourceHeight));
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    const data = new Uint8Array(width * height);
    let selectedPixels = 0;
    for (let oy = 0; oy < height; oy += 1) {
      const sy = Math.min(sourceHeight - 1, Math.floor(((oy + 0.5) * sourceHeight) / height));
      for (let ox = 0; ox < width; ox += 1) {
        const sx = Math.min(sourceWidth - 1, Math.floor(((ox + 0.5) * sourceWidth) / width));
        if (mask.data[sy * sourceWidth + sx]) {
          data[oy * width + ox] = 255;
          selectedPixels += 1;
        }
      }
    }
    if (selectedPixels === 0) throw new Error("没有识别到明显的物体，请换个位置或改用手动蒙版");
    self.postMessage({ type: "result", requestId: message.requestId, width, height, data: data.buffer, point }, [data.buffer]);
  } catch (error) {
    self.postMessage({ type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) });
  }
}

self.onmessage = (event) => {
  const message = event.data;
  if (message.type === "load") void ensureLoaded();
  else if (message.type === "select") queue = queue.then(() => select(message)).catch(() => {});
};
