/**
 * Client-side SVG parsing, layer discovery, sanitization and serialization.
 *
 * The viewer treats each direct child of the root <svg> as one toggleable layer
 * (resources such as <defs>, <style> and <filter> stay in the document). Parsed
 * documents are DOM-backed and cached serializations are derived from a clone,
 * so consumers never need to re-parse while toggling layers.
 */

export interface SvgLayer {
  id: string;
  label: string;
  index: number;
}

export interface SvgDocument {
  root: SVGSVGElement;
  layers: SvgLayer[];
  source: string;
}

export const MAX_SVG_LAYERS = 40;

export class SvgInvalidError extends Error {
  readonly code = "SVG_INVALID" as const;

  constructor(message = "SVG is invalid") {
    super(message);
    this.name = "SvgInvalidError";
  }
}

export class SvgLayerLimitError extends Error {
  readonly count: number;
  readonly limit = MAX_SVG_LAYERS;

  constructor(count: number) {
    super(
      "SVG contains " + count + " layers; the maximum supported is " + MAX_SVG_LAYERS
    );
    this.name = "SvgLayerLimitError";
    this.count = count;
  }
}

/** Non-visual root children that belong to the document, not the layer list. */
const NON_LAYER_TAGS = new Set<string>([
  "defs",
  "style",
  "lineargradient",
  "radialgradient",
  "gradient",
  "filter",
  "clippath",
  "mask",
  "symbol",
  "pattern",
  "marker",
  "title",
  "desc",
  "metadata",
  "script",
  "foreignobject",
  "animate",
  "animatetransform",
  "animatemotion",
  "animatecolor",
  "set",
  "discard",
  "view",
  "cursor",
  "font",
  "font-face",
  "font-face-format",
  "font-face-name",
  "font-face-src",
  "font-face-uri",
  "glyph",
  "missing-glyph",
  "altglyph",
  "altglyphdef",
  "altglyphitem",
  "color-profile",
  "solidcolor",
  "hatch",
  "hatchpath",
  "meshgradient",
  "meshpatch",
  "meshrow",
  "mpath",
]);

const DANGEROUS_TAGS = new Set<string>([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "link",
  "meta",
  "base",
  "form",
  "input",
  "button",
  "textarea",
  "select",
]);

const URL_ATTRIBUTES = new Set<string>([
  "href",
  "src",
  "srcset",
  "action",
  "formaction",
  "poster",
]);

const URL_RE =
  /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;

function tagOf(element: Element): string {
  return (element.localName || element.tagName || "").toLowerCase();
}

function isLayerElement(element: Element): boolean {
  return !NON_LAYER_TAGS.has(tagOf(element));
}

function directLayerElements(root: Element): Element[] {
  return Array.from(root.children).filter(isLayerElement);
}

function isSafeDataUrl(value: string): boolean {
  if (!/^data:/i.test(value)) return false;
  return !/^data:\s*(?:text\/html|application\/xhtml\+xml|text\/javascript)/i.test(
    value
  );
}

function sanitizeCss(css: string): string {
  let out = css.replace(
    /@import\s+(?:url\([^)]*\)\s*|"[^"]*"|'[^']*')[^;]*;?/gi,
    ""
  );
  out = out.replace(/expression\s*\(/gi, "(");
  out = out.replace(/\b(?:javascript|vbscript)\s*:/gi, "");
  out = out.replace(
    URL_RE,
    (
      match: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bare: string | undefined
    ): string => {
      const target = (doubleQuoted ?? singleQuoted ?? bare ?? "").trim();
      if (target.startsWith("#")) return match;
      if (isSafeDataUrl(target)) return match;
      return "none";
    }
  );
  return out;
}

function sanitizeAttributeValue(name: string, value: string): string | null {
  const lower = name.toLowerCase();
  if (lower === "xmlns" || lower.startsWith("xmlns:")) return value;
  if (lower.startsWith("on")) return null;

  const local = lower.lastIndexOf(":") >= 0 ? lower.slice(lower.lastIndexOf(":") + 1) : lower;
  if (local.startsWith("on")) return null;

  if (URL_ATTRIBUTES.has(local)) {
    const trimmed = value.trim();
    // srcset is a comma-separated URL list that cannot be validated as one URL.
    if (local === "srcset") return null;
    if (trimmed.startsWith("#")) return trimmed;
    if (isSafeDataUrl(trimmed)) return trimmed;
    return null;
  }

  if (/url\s*\(|@import|expression\s*\(|javascript\s*:|vbscript\s*:/i.test(value)) {
    const cleaned = sanitizeCss(value);
    if (/(?:javascript|vbscript)\s*:/i.test(cleaned)) return null;
    return cleaned;
  }

  return value;
}

function sanitizeElementTree(root: Element): void {
  const all: Element[] = [root, ...Array.from(root.querySelectorAll("*"))];
  for (const element of all) {
    const tag = tagOf(element);
    if (element !== root && DANGEROUS_TAGS.has(tag)) {
      element.remove();
      continue;
    }

    for (const attribute of Array.from(element.attributes)) {
      const cleaned = sanitizeAttributeValue(attribute.name, attribute.value);
      if (cleaned === null) {
        element.removeAttribute(attribute.name);
      } else if (cleaned !== attribute.value) {
        attribute.value = cleaned;
      }
    }

    if (tag === "style") {
      const css = element.textContent ?? "";
      const cleanedCss = sanitizeCss(css);
      if (cleanedCss !== css) element.textContent = cleanedCss;
    }
  }
}

/**
 * Remove doctype declarations (including an internal subset) and stray entity
 * declarations before handing text to the XML parser. Bracket/quote aware so a
 * subset such as <!DOCTYPE svg [ <!ENTITY ...> ]> is consumed as a whole.
 */
function stripDoctypeAndEntities(text: string): string {
  let result = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let lower = result.toLowerCase();
  let start = lower.indexOf("<!doctype");
  while (start !== -1) {
    let depth = 0;
    let quote = "";
    let index = start + 9;
    for (; index < result.length; index += 1) {
      const char = result[index];
      if (quote !== "") {
        if (char === quote) quote = "";
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === "[") {
        depth += 1;
        continue;
      }
      if (char === "]") {
        depth = Math.max(0, depth - 1);
        continue;
      }
      if (char === ">" && depth === 0) {
        index += 1;
        break;
      }
    }
    result = result.slice(0, start) + result.slice(index);
    lower = result.toLowerCase();
    start = lower.indexOf("<!doctype");
  }
  return result.replace(/<!ENTITY\b[^>]*>/gi, "");
}

function parseXmlRoot(text: string): Element {
  if (typeof text !== "string" || text.trim() === "") {
    throw new SvgInvalidError("SVG text is empty");
  }

  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(
      stripDoctypeAndEntities(text),
      "image/svg+xml"
    );
  } catch {
    throw new SvgInvalidError("SVG could not be parsed");
  }

  if (doc.getElementsByTagName("parsererror").length > 0) {
    throw new SvgInvalidError("SVG could not be parsed");
  }

  const root = doc.documentElement;
  if (!root || root.nodeType !== 1) {
    throw new SvgInvalidError("SVG document has no root element");
  }
  return root;
}

interface IdDefinition {
  position: number;
  id: string;
}

function nextFreeId(
  base: string,
  used: Set<string>,
  reserved: Set<string>
): string {
  for (let suffix = 2; suffix < 100000; suffix += 1) {
    const candidate = base + "-" + suffix;
    if (!used.has(candidate) && !reserved.has(candidate)) return candidate;
  }
  throw new SvgInvalidError("Could not allocate a unique SVG id");
}

function chooseDefinition(
  definitions: Map<string, IdDefinition[]>,
  originalId: string,
  position: number
): string | undefined {
  const candidates = definitions.get(originalId);
  if (!candidates || candidates.length === 0) return undefined;
  let chosen = candidates[0].id;
  for (const candidate of candidates) {
    if (candidate.position <= position) chosen = candidate.id;
    else break;
  }
  return chosen;
}

function replaceUrlRefs(
  value: string,
  position: number,
  definitions: Map<string, IdDefinition[]>
): string {
  return value.replace(
    URL_RE,
    (match: string, doubleQuoted: string | undefined, singleQuoted: string | undefined, bare: string | undefined): string => {
      const raw = (doubleQuoted ?? singleQuoted ?? bare ?? "").trim();
      if (!raw.startsWith("#")) return match;
      const resolved = chooseDefinition(definitions, raw.slice(1), position);
      if (resolved === undefined) return match;
      return "url(#" + resolved + ")";
    }
  );
}

function normalizeLayers(root: Element): SvgLayer[] {
  const layerElements = directLayerElements(root);
  if (layerElements.length > MAX_SVG_LAYERS) {
    throw new SvgLayerLimitError(layerElements.length);
  }

  const layerIndex = new Map<Element, number>();
  layerElements.forEach((element, index) => layerIndex.set(element, index));

  const all: Element[] = [root, ...Array.from(root.querySelectorAll("*"))];
  const originalIds: Array<string | null> = all.map((element) => {
    const raw = element.getAttribute("id");
    return raw !== null && raw.trim() !== "" ? raw : null;
  });

  const reserved = new Set<string>();
  for (const id of originalIds) {
    if (id !== null) reserved.add(id);
  }

  const used = new Set<string>();
  const definitions = new Map<string, IdDefinition[]>();

  for (let position = 0; position < all.length; position += 1) {
    const element = all[position];
    const original = originalIds[position];
    const index = layerIndex.get(element);

    let id: string | null = original;
    if (id === null) {
      if (index === undefined) continue;
      const auto = "layer-" + index;
      id = used.has(auto) || reserved.has(auto) ? nextFreeId(auto, used, reserved) : auto;
    } else if (used.has(id)) {
      id = nextFreeId(id, used, reserved);
    }

    used.add(id);
    if (element.getAttribute("id") !== id) element.setAttribute("id", id);

    if (original !== null) {
      const entries = definitions.get(original) ?? [];
      entries.push({ position, id });
      definitions.set(original, entries);
    }
  }

  const positionByElement = new Map<Element, number>();
  all.forEach((element, position) => positionByElement.set(element, position));

  for (const element of all) {
    const position = positionByElement.get(element) ?? 0;
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      if (name === "id") continue;
      if (name === "href" || name.endsWith(":href")) {
        const value = attribute.value.trim();
        if (value.startsWith("#") && value.length > 1) {
          const resolved = chooseDefinition(definitions, value.slice(1), position);
          if (resolved !== undefined && resolved !== value.slice(1)) {
            attribute.value = "#" + resolved;
          }
        }
      } else if (/url\s*\(/i.test(attribute.value)) {
        attribute.value = replaceUrlRefs(attribute.value, position, definitions);
      }
    }

    if (tagOf(element) === "style") {
      const css = element.textContent ?? "";
      if (/url\s*\(/i.test(css)) {
        const next = replaceUrlRefs(css, position, definitions);
        if (next !== css) element.textContent = next;
      }
    }
  }

  return layerElements.map((element, index) => {
    const id = element.getAttribute("id") ?? "layer-" + index;
    const originalId = originalIds[positionByElement.get(element) ?? -1];
    const hadOriginalId = typeof originalId === "string";
    let label = (element.getAttribute("aria-label") ?? "").trim();
    if (!label) {
      let title = "";
      for (const child of Array.from(element.children)) {
        if (tagOf(child) === "title") {
          title = (child.textContent ?? "").trim();
          break;
        }
      }
      // An auto-generated id is a stable reference, not a human-readable name.
      label = title || (hadOriginalId ? id : "") || "图层 " + (index + 1);
    }
    return { id, label: label.slice(0, 80), index };
  });
}

/**
 * Parse SVG text into a DOM-backed document plus its layer metadata.
 * All documents returned here have already been sanitized.
 */
export function parseSvg(text: string): SvgDocument {
  const root = parseXmlRoot(text);
  if (tagOf(root) !== "svg") {
    throw new SvgInvalidError("SVG root element is missing");
  }
  sanitizeElementTree(root);
  const layers = normalizeLayers(root);
  return { root: root as unknown as SVGSVGElement, layers, source: text };
}

/**
 * Sanitize an SVG string, Document, or Element and return serialized XML.
 * The passed Document/Element is never mutated.
 */
export function sanitizeSvg(svgText: string | Document | Element): string {
  let root: Element;
  let parsedFromText = false;

  if (typeof svgText === "string") {
    root = parseXmlRoot(svgText);
    parsedFromText = true;
  } else if (svgText.nodeType === 9) {
    const documentRoot = (svgText as Document).documentElement;
    if (!documentRoot) throw new SvgInvalidError("SVG document has no root element");
    root = documentRoot;
  } else {
    root = svgText as Element;
  }

  // A dangerous element as the tree root cannot be removed, so output nothing.
  if (DANGEROUS_TAGS.has(tagOf(root))) return "";
  const target = parsedFromText ? root : (root.cloneNode(true) as Element);
  sanitizeElementTree(target);
  const out = new XMLSerializer().serializeToString(target);
  rememberSanitized(out);
  return out;
}

interface DocCache {
  serialized: Map<string, string>;
  previews: Map<string, { text: string; layers: SvgLayer[] }>;
}

const DOC_CACHES = new WeakMap<SvgDocument, DocCache>();

function docCacheFor(doc: SvgDocument): DocCache {
  let cache = DOC_CACHES.get(doc);
  if (!cache) {
    cache = { serialized: new Map<string, string>(), previews: new Map() };
    DOC_CACHES.set(doc, cache);
  }
  return cache;
}

function hiddenKey(doc: SvgDocument, hidden: ReadonlySet<string>): string {
  const ids: string[] = [];
  for (const layer of doc.layers) {
    if (hidden.has(layer.id)) ids.push(layer.id);
  }
  return ids.join("\u0000");
}

function setBounded<K, V>(cache: Map<K, V>, key: K, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > 64) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Recently produced safe strings that do not need to be sanitized again. */
const SANITIZED_OUTPUTS = new Set<string>();

function rememberSanitized(text: string): void {
  if (SANITIZED_OUTPUTS.size >= 256) {
    const oldest = SANITIZED_OUTPUTS.values().next().value;
    if (oldest !== undefined) SANITIZED_OUTPUTS.delete(oldest);
  }
  SANITIZED_OUTPUTS.add(text);
}

/**
 * Serialize a document with the listed layer ids removed. The result depends
 * only on the set (not iteration order) and is cached per document.
 */
export function serializeSvgWithHidden(
  doc: SvgDocument,
  hidden: ReadonlySet<string>
): string {
  const cache = docCacheFor(doc);
  const key = hiddenKey(doc, hidden);
  const hit = cache.serialized.get(key);
  if (hit !== undefined) {
    cache.serialized.delete(key);
    cache.serialized.set(key, hit);
    return hit;
  }

  const clone = doc.root.cloneNode(true) as Element;
  const layerElements = directLayerElements(clone);
  for (let index = 0; index < layerElements.length; index += 1) {
    const layer = doc.layers[index];
    if (layer && hidden.has(layer.id)) layerElements[index].remove();
  }
  sanitizeElementTree(clone);
  const out = new XMLSerializer().serializeToString(clone);
  setBounded(cache.serialized, key, out);
  rememberSanitized(out);
  return out;
}

/**
 * Returns the hidden-layer preview text and the document layer metadata.
 * Repeated calls with the same hidden set reuse both the text and object.
 */
export function getSvgLayerPreview(
  doc: SvgDocument,
  hidden: ReadonlySet<string>
): { text: string; layers: SvgLayer[] } {
  const cache = docCacheFor(doc);
  const key = hiddenKey(doc, hidden);
  const hit = cache.previews.get(key);
  if (hit !== undefined) {
    cache.previews.delete(key);
    cache.previews.set(key, hit);
    return hit;
  }
  const preview = { text: serializeSvgWithHidden(doc, hidden), layers: doc.layers };
  setBounded(cache.previews, key, preview);
  return preview;
}

/**
 * Extract one layer with the document's shared resource nodes and root
 * presentation attributes retained. Accepts parsed documents to avoid reparse.
 */
export function extractSvgLayer(
  svgText: string | SvgDocument,
  layerId: string
): string {
  const doc = typeof svgText === "string" ? parseSvg(svgText) : svgText;
  if (!doc.layers.some((layer) => layer.id === layerId)) {
    throw new SvgInvalidError("Unknown SVG layer: " + layerId);
  }
  const hidden = new Set<string>();
  for (const layer of doc.layers) {
    if (layer.id !== layerId) hidden.add(layer.id);
  }
  return serializeSvgWithHidden(doc, hidden);
}

/** Build a Blob that is always safe to hand to an <img>/object URL. */
export function renderSvgBlob(svgText: string): Blob {
  let text = svgText;
  if (!SANITIZED_OUTPUTS.has(svgText)) {
    text = sanitizeSvg(svgText);
  }
  return new Blob([text], { type: "image/svg+xml" });
}

const SVG_CACHE_LIMIT = 8;
const SVG_CACHE = new Map<string, SvgDocument>();
const SVG_INFLIGHT = new Map<string, Promise<SvgDocument>>();

/**
 * Cache parsed SVG documents by caller-supplied key. Concurrent calls share
 * one load, the eight most recently used documents are kept, and failures are
 * never cached.
 */
export function parseSvgCached(
  key: string,
  load: () => Promise<string>
): Promise<SvgDocument> {
  const cached = SVG_CACHE.get(key);
  if (cached !== undefined) {
    SVG_CACHE.delete(key);
    SVG_CACHE.set(key, cached);
    return Promise.resolve(cached);
  }

  const pending = SVG_INFLIGHT.get(key);
  if (pending !== undefined) return pending;

  let resolveJob: (doc: SvgDocument) => void = () => {};
  let rejectJob: (reason?: unknown) => void = () => {};
  const promise = new Promise<SvgDocument>((resolve, reject) => {
    resolveJob = resolve;
    rejectJob = reject;
  });
  SVG_INFLIGHT.set(key, promise);

  void (async () => {
    try {
      const text = await load();
      const doc = parseSvg(text);
      SVG_CACHE.delete(key);
      SVG_CACHE.set(key, doc);
      while (SVG_CACHE.size > SVG_CACHE_LIMIT) {
        const oldest = SVG_CACHE.keys().next().value;
        if (oldest === undefined) break;
        SVG_CACHE.delete(oldest);
      }
      resolveJob(doc);
    } catch (error) {
      rejectJob(error);
    } finally {
      if (SVG_INFLIGHT.get(key) === promise) SVG_INFLIGHT.delete(key);
    }
  })();

  return promise;
}
