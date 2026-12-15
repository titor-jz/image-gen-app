/**
 * SVG 图层工具（香蕉 SVG 图层结果专用）。
 *
 * 上游 `task=SVG_LAYERING` 返回的是一整份 SVG（内嵌位图/矢量图层），没有
 * 「拆层」API。这里做的是查看器层的轻量能力：按根节点下的直接子元素
 * （优先 <g>，否则 <image>/<text>/<path>）列出图层，勾选显隐、单层另存。
 * 不改变原始结果，只影响查看器渲染；解析失败一律降级为「没有图层」。
 */

const LAYER_TAGS = new Set(["g", "image", "text", "use", "path", "rect"]);
const MAX_LAYERS = 40;

export interface SvgLayer {
  id: string;
  label: string;
}

function parse(svgText: string): Document | null {
  if (typeof DOMParser === "undefined") return null;
  const doc = new DOMParser().parseFromString(svgText, "image/svg+xml");
  if (doc.querySelector("parsererror")) return null;
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== "svg") return null;
  return doc;
}

function layerElements(root: Element): Element[] {
  const children = Array.from(root.children).filter((el) =>
    LAYER_TAGS.has(el.tagName.toLowerCase())
  );
  // 有 <g> 就按组分层；否则把直接绘制的元素当层
  const groups = children.filter((el) => el.tagName.toLowerCase() === "g");
  return (groups.length > 0 ? groups : children).slice(0, MAX_LAYERS);
}

/** 给每个候选层分配稳定 id（就地写进文档，调用方负责序列化/使用） */
function ensureIds(elements: Element[]): SvgLayer[] {
  return elements.map((el, i) => {
    const existing = el.getAttribute("id") || el.getAttribute("aria-label");
    const id = existing?.slice(0, 80) || `layer-${i + 1}`;
    el.setAttribute("data-svg-layer", id);
    return { id, label: existing?.slice(0, 80) || `图层 ${i + 1}` };
  });
}

export function parseSvgLayers(svgText: string): SvgLayer[] {
  const doc = parse(svgText);
  if (!doc) return [];
  return ensureIds(layerElements(doc.documentElement));
}

/** 把隐藏图层写成内联 <style>（data URL 渲染时也能生效），返回新 SVG 文本 */
export function buildSvgWithHidden(svgText: string, hidden: ReadonlySet<string>): string {
  if (hidden.size === 0) return svgText;
  const doc = parse(svgText);
  if (!doc) return svgText;
  const root = doc.documentElement;
  // 解析出来的是新文档：必须重新写一遍 data-svg-layer（parseSvgLayers 只在它自己
  // 那份文档里写过），否则下面的属性匹配恒为 null，隐藏永远不生效。
  ensureIds(layerElements(root));
  const style = doc.createElementNS("http://www.w3.org/2000/svg", "style");
  style.textContent = `[data-svg-layer-hidden="1"]{display:none}`;
  root.appendChild(style);
  for (const el of layerElements(root)) {
    const id = el.getAttribute("data-svg-layer");
    if (id && hidden.has(id)) el.setAttribute("data-svg-layer-hidden", "1");
  }
  return new XMLSerializer().serializeToString(root);
}

/**
 * 单独导出一个图层：保留原 svg 的 viewBox/尺寸，只挂该层。
 * 图层里如果引用外部 defs（渐变等）会一起带上（整棵子树序列化）。
 */
export function buildSvgLayerOnly(svgText: string, layerId: string): string | null {
  const doc = parse(svgText);
  if (!doc) return null;
  const root = doc.documentElement;
  // 同 buildSvgWithHidden：重解析后先补 data-svg-layer，否则永远找不到目标层
  ensureIds(layerElements(root));
  const target = layerElements(root).find((el) => el.getAttribute("data-svg-layer") === layerId);
  if (!target) return null;

  const out = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const attr of ["viewBox", "width", "height", "preserveAspectRatio"]) {
    const v = root.getAttribute(attr);
    if (v) out.setAttribute(attr, v);
  }
  out.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  out.appendChild(target.cloneNode(true));
  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(out)}`;
}

/** 浏览器里触发一个 SVG 下载 */
export function downloadSvgText(svgText: string, filename: string): void {
  const blob = new Blob([svgText], { type: "image/svg+xml" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename.endsWith(".svg") ? filename : `${filename}.svg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}
