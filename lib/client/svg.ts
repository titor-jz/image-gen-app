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
  "animate",
  "animatetransform",
  "animatemotion",
  "animatecolor",
  "set",
  "discard",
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

/**
 * Reject CSS escapes outright and remove comments outside strings. Escapes can
 * spell "url" or "@import" without any literal match, so fail closed instead of
 * trying to decode them. Removing comments first catches comment-obfuscated
 * at-rules and URLs; malformed comments or strings also fail closed.
 */
function normalizeCssForSanitizing(css: string): string | null {
  let out = "";
  let quote: string | null = null;
  for (let index = 0; index < css.length; index += 1) {
    const char = css[index];
    if (char === "\\") return null;
    if (quote !== null) {
      if (char === "\n" || char === "\r") return null;
      out += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      continue;
    }
    if (char === "/" && css[index + 1] === "*") {
      const end = css.indexOf("*/", index + 2);
      if (end === -1) return null;
      index = end + 1;
      continue;
    }
    out += char;
  }
  return quote === null ? out : null;
}

/** Remove whole @import statements, respecting quoted strings, or fail closed. */
function stripCssImports(css: string): string | null {
  let out = "";
  let index = 0;
  let quote: string | null = null;
  while (index < css.length) {
    const char = css[index];
    if (quote !== null) {
      out += char;
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    if (
      char === "@" &&
      /^@import(?![A-Za-z0-9_-])/i.test(css.slice(index, index + 8))
    ) {
      let end = index + 7;
      let importQuote: string | null = null;
      for (; end < css.length; end += 1) {
        const inner = css[end];
        if (importQuote !== null) {
          if (inner === importQuote) importQuote = null;
          continue;
        }
        if (inner === '"' || inner === "'") {
          importQuote = inner;
          continue;
        }
        if (inner === ";") {
          end += 1;
          break;
        }
        if (inner === "{" || inner === "}") return null;
      }
      index = end;
      continue;
    }
    out += char;
    index += 1;
  }
  return quote === null ? out : null;
}

function isSafeCssUrlTarget(value: string): boolean {
  if (value.startsWith("#")) {
    return value.length > 1 && !/[\s"'()\\<>]/.test(value.slice(1));
  }
  return isSafeDataUrl(value);
}

/**
 * Parse every url() function after comments/escapes are handled. Internal
 * fragments and safe data URLs are kept verbatim; any other target becomes
 * "none". Unclosed or malformed url() syntax fails the whole stylesheet.
 */
function sanitizeCssUrls(css: string): string | null {
  let out = "";
  let index = 0;
  let quote: string | null = null;
  while (index < css.length) {
    const char = css[index];
    if (quote !== null) {
      out += char;
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    if (
      (char === "u" || char === "U") &&
      (index === 0 || !/[A-Za-z0-9_-]/.test(css[index - 1])) &&
      css.slice(index, index + 3).toLowerCase() === "url"
    ) {
      let cursor = index + 3;
      while (cursor < css.length && /\s/.test(css[cursor])) cursor += 1;
      if (css[cursor] === "(") {
        cursor += 1;
        while (cursor < css.length && /\s/.test(css[cursor])) cursor += 1;
        let target = "";
        if (css[cursor] === '"' || css[cursor] === "'") {
          const targetQuote = css[cursor];
          cursor += 1;
          const start = cursor;
          while (cursor < css.length && css[cursor] !== targetQuote) cursor += 1;
          if (cursor >= css.length) return null;
          target = css.slice(start, cursor);
          cursor += 1;
          while (cursor < css.length && /\s/.test(css[cursor])) cursor += 1;
          if (css[cursor] !== ")") return null;
          cursor += 1;
        } else {
          const start = cursor;
          while (cursor < css.length && css[cursor] !== ")") cursor += 1;
          if (cursor >= css.length) return null;
          const raw = css.slice(start, cursor);
          cursor += 1;
          target = raw.trim();
          if (/[\s"'()\\]/.test(target)) return null;
        }
        if (isSafeCssUrlTarget(target.trim())) out += css.slice(index, cursor);
        else out += "none";
        index = cursor;
        continue;
      }
    }
    out += char;
    index += 1;
  }
  return quote === null ? out : null;
}

function sanitizeCss(css: string): string | null {
  const normalized = normalizeCssForSanitizing(css);
  if (normalized === null) return null;
  const withoutImports = stripCssImports(normalized);
  if (withoutImports === null) return null;
  const cleaned = sanitizeCssUrls(withoutImports);
  if (cleaned === null) return null;
  if (/@import\b/i.test(cleaned)) return null;
  if (/(?:javascript|vbscript)\s*:/i.test(cleaned)) return null;
  if (/expression\s*\(/i.test(cleaned)) return null;
  if (/(?:^|[^a-z0-9-])(?:-webkit-)?image-set\s*\(/i.test(cleaned)) return null;
  if (/(?:^|[^a-z0-9-])src\s*\(/i.test(cleaned)) return null;
  if (/(?:https?|ftp):\/\//i.test(cleaned)) return null;
  return cleaned;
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

  if (
    local === "style" ||
    value.includes("\\") ||
    value.includes("/*") ||
    /url\s*\(|@import|expression\s*\(|javascript\s*:|vbscript\s*:/i.test(value)
  ) {
    const cleaned = sanitizeCss(value);
    if (cleaned === null) return null;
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
      if (cleanedCss === null) element.textContent = "";
      else if (cleanedCss !== css) element.textContent = cleanedCss;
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

interface DocCacheEntry {
  text: string;
  preview?: { text: string; layers: SvgLayer[] };
}

interface DocCache {
  entries: Map<string, DocCacheEntry>;
  bytes: number;
}

const DOC_CACHES = new WeakMap<SvgDocument, DocCache>();
const DOC_CACHE_ENTRY_LIMIT = 2;
const DOC_CACHE_BYTE_LIMIT = 24 * 1024 * 1024;
const RECENT_SANITIZED_LIMIT = 4;
const RECENT_SANITIZED_BYTE_LIMIT = 24 * 1024 * 1024;

// JS strings are UTF-16; charging two bytes per code unit conservatively
// estimates in-memory bytes for both caches below.
function textByteWeight(text: string): number {
  return text.length * 2;
}

function docCacheFor(doc: SvgDocument): DocCache {
  let cache = DOC_CACHES.get(doc);
  if (!cache) {
    cache = { entries: new Map<string, DocCacheEntry>(), bytes: 0 };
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

function touchDocCacheEntry(cache: DocCache, key: string): DocCacheEntry | undefined {
  const entry = cache.entries.get(key);
  if (entry !== undefined) {
    cache.entries.delete(key);
    cache.entries.set(key, entry);
  }
  return entry;
}

function dropOldestDocCacheEntry(cache: DocCache): void {
  const oldestKey = cache.entries.keys().next().value;
  if (oldestKey === undefined) return;
  const oldest = cache.entries.get(oldestKey);
  cache.entries.delete(oldestKey);
  if (oldest !== undefined) cache.bytes -= textByteWeight(oldest.text);
}

function rememberDocCacheEntry(cache: DocCache, key: string, text: string): void {
  const existing = cache.entries.get(key);
  if (existing !== undefined) {
    cache.entries.delete(key);
    cache.bytes -= textByteWeight(existing.text);
  }
  const bytes = textByteWeight(text);
  if (bytes > DOC_CACHE_BYTE_LIMIT) return;
  cache.entries.set(key, { text });
  cache.bytes += bytes;
  while (
    cache.entries.size > DOC_CACHE_ENTRY_LIMIT ||
    cache.bytes > DOC_CACHE_BYTE_LIMIT
  ) {
    dropOldestDocCacheEntry(cache);
  }
}

/** Recently produced safe strings that do not need to be sanitized again. */
const SANITIZED_OUTPUTS = new Map<string, number>();
let sanitizedOutputBytes = 0;

function rememberSanitized(text: string): void {
  const previous = SANITIZED_OUTPUTS.get(text);
  if (previous !== undefined) {
    SANITIZED_OUTPUTS.delete(text);
    sanitizedOutputBytes -= previous;
  }
  const bytes = textByteWeight(text);
  if (bytes > RECENT_SANITIZED_BYTE_LIMIT) return;
  SANITIZED_OUTPUTS.set(text, bytes);
  sanitizedOutputBytes += bytes;
  while (
    SANITIZED_OUTPUTS.size > RECENT_SANITIZED_LIMIT ||
    sanitizedOutputBytes > RECENT_SANITIZED_BYTE_LIMIT
  ) {
    const oldest = SANITIZED_OUTPUTS.keys().next().value;
    if (oldest === undefined) break;
    const oldestBytes = SANITIZED_OUTPUTS.get(oldest) ?? 0;
    SANITIZED_OUTPUTS.delete(oldest);
    sanitizedOutputBytes -= oldestBytes;
  }
}

function wasSanitized(text: string): boolean {
  const bytes = SANITIZED_OUTPUTS.get(text);
  if (bytes === undefined) return false;
  SANITIZED_OUTPUTS.delete(text);
  SANITIZED_OUTPUTS.set(text, bytes);
  return true;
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
  const hit = touchDocCacheEntry(cache, key);
  if (hit !== undefined) return hit.text;

  const clone = doc.root.cloneNode(true) as Element;
  const layerElements = directLayerElements(clone);
  for (let index = 0; index < layerElements.length; index += 1) {
    const layer = doc.layers[index];
    if (layer && hidden.has(layer.id)) layerElements[index].remove();
  }
  sanitizeElementTree(clone);
  const out = new XMLSerializer().serializeToString(clone);
  rememberDocCacheEntry(cache, key, out);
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
  const hit = touchDocCacheEntry(cache, key);
  if (hit !== undefined) {
    if (hit.preview === undefined) {
      hit.preview = { text: hit.text, layers: doc.layers };
    }
    return hit.preview;
  }
  const text = serializeSvgWithHidden(doc, hidden);
  const inserted = cache.entries.get(key);
  if (inserted !== undefined) {
    inserted.preview = { text: inserted.text, layers: doc.layers };
    return inserted.preview;
  }
  return { text, layers: doc.layers };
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
  if (!wasSanitized(svgText)) {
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
