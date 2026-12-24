// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SVG_LAYERS,
  SvgLayerLimitError,
  extractSvgLayer,
  getSvgLayerPreview,
  parseSvg,
  parseSvgCached,
  renderSvgBlob,
  sanitizeSvg,
  serializeSvgWithHidden,
} from "@/lib/client/svg";

const NS = 'xmlns="http://www.w3.org/2000/svg"';

function makeSvg(inner: string, attrs = 'viewBox="0 0 10 10"'): string {
  return '<svg ' + NS + ' ' + attrs + '>' + inner + '</svg>';
}

function serialize(el: Element): string {
  return new XMLSerializer().serializeToString(el);
}

let cacheKeySeq = 0;
function cacheKey(label: string): string {
  cacheKeySeq += 1;
  return 'svg-test:' + label + ':' + cacheKeySeq;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseSvg / layers", () => {
  it("[DATA-05] single-layer extraction keeps root defs, styles and gradients", () => {
    const svg = '<svg ' + NS + ' viewBox="0 0 10 10"><defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs><style>.a{fill:url(#g)}</style><g id="l1"><rect class="a" width="10" height="10"/></g><g id="l2"><circle cx="5" cy="5" r="2"/></g></svg>';
    const out = extractSvgLayer(svg, "l1");
    expect(out).toContain("<defs");
    expect(out).toContain("linearGradient");
    expect(out).toContain("<style");
    expect(out).toContain("rect");
    expect(out).not.toContain("circle");
  });

  it("[DATA-06] every root direct child is a layer, including mixed <g> and bare shapes", () => {
    const svg = makeSvg(
      '<defs><linearGradient id="res"><stop offset="0"/></linearGradient></defs>' +
        "<style>.a{fill:red}</style>" +
        '<g id="group-a"><rect width="1" height="1"/></g>' +
        '<rect id="bare" width="2" height="2"/>' +
        '<circle cx="3" cy="3" r="1"/>' +
        '<g id="group-b"><path d="M0 0"/></g>' +
        '<filter id="res-filter"><feGaussianBlur stdDeviation="1"/></filter>' +
        '<clipPath id="res-clip"><rect width="1" height="1"/></clipPath>'
    );
    const doc = parseSvg(svg);
    expect(doc.source).toBe(svg);
    expect(doc.root.localName).toBe("svg");
    expect(doc.layers.map((layer) => layer.id)).toEqual(["group-a", "bare", "layer-2", "group-b"]);
    expect(doc.layers.map((layer) => layer.index)).toEqual([0, 1, 2, 3]);
    expect(doc.layers.every((layer) => layer.label.length > 0)).toBe(true);
    expect(doc.root.querySelector("defs")).not.toBeNull();
    expect(doc.root.querySelector("style")).not.toBeNull();
    expect(doc.root.querySelector("#res-filter")).not.toBeNull();
  });

  it("[DATA-06] missing ids become stable layer-{index} ids and inputs are reproducible", () => {
    const svg = makeSvg('<rect width="1" height="1"/><g id="named"><circle r="1"/></g><path d="M0 0"/>');
    const a = parseSvg(svg);
    const b = parseSvg(svg);
    expect(a.layers.map((layer) => layer.id)).toEqual(["layer-0", "named", "layer-2"]);
    expect(b.layers.map((layer) => layer.id)).toEqual(a.layers.map((layer) => layer.id));
    expect(a.layers[1].label).toBe("named");
    expect(a.root.querySelectorAll("[id]")).toHaveLength(3);
    expect(a.root.querySelector('[id="layer-0"]')).not.toBeNull();
  });

  it("[DATA-06] duplicate ids are renamed uniquely and url()/href references follow them", () => {
    const svg =
      '<svg ' + NS + ' xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">' +
      '<defs>' +
      '<linearGradient id="paint"><stop offset="0" stop-color="red"/></linearGradient>' +
      '<linearGradient id="paint"><stop offset="1" stop-color="blue"/></linearGradient>' +
      '<clipPath id="clip"><rect width="5" height="5"/></clipPath>' +
      '<clipPath id="clip"><rect width="2" height="2"/></clipPath>' +
      '</defs>' +
      '<style>.x{fill:url(#paint)}</style>' +
      '<g id="dup"><rect class="x" width="1" height="1"/></g>' +
      '<g id="dup"><rect class="x" width="2" height="2" clip-path="url(#clip)"/><use href="#dup"/></g>' +
      '</svg>';
    const doc = parseSvg(svg);
    expect(doc.layers.map((layer) => layer.id)).toEqual(["dup", "dup-2"]);
    const ids = Array.from(doc.root.querySelectorAll("[id]")).map((el) => el.getAttribute("id"));
    expect(new Set(ids).size).toBe(ids.length);
    const xml = serialize(doc.root);
    expect(xml).toContain('id="dup-2"');
    expect(xml).toContain("url(#paint-2)");
    expect(xml).toContain("url(#clip-2)");
    expect(xml).toContain('href="#dup-2"');
    const again = parseSvg(serializeSvgWithHidden(doc, new Set()));
    expect(again.layers.map((layer) => layer.id)).toEqual(["dup", "dup-2"]);
  });

  it("[DATA-06] rejects more than MAX_SVG_LAYERS explicitly instead of truncating", () => {
    const layers = (count: number) =>
      Array.from({ length: count }, (_, i) => '<g id="layer-' + i + '"><rect width="1" height="1"/></g>').join("");
    expect(MAX_SVG_LAYERS).toBe(40);
    const full = parseSvg(makeSvg(layers(40)));
    expect(full.layers).toHaveLength(40);
    let caught: unknown;
    try {
      parseSvg(makeSvg(layers(41)));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SvgLayerLimitError);
    expect((caught as Error).name).toBe("SvgLayerLimitError");
    expect((caught as Error).message).toContain("41");
    expect((caught as Error).message).toContain("40");
  });

  it("labels come from aria-label, id, or a numbered fallback", () => {
    const svg = makeSvg(
      '<g id="first"><rect width="1" height="1"/></g>' +
        '<g aria-label="Background"><circle r="1"/></g>' +
        '<g><title>Foreground</title><path d="M0 0"/></g>' +
        "<rect/>"
    );
    const doc = parseSvg(svg);
    expect(doc.layers.map((layer) => layer.label)).toEqual(["first", "Background", "Foreground", "图层 4"]);
    expect(doc.layers[3].id).toBe("layer-3");
  });

  it("parses an SVG without an explicit xmlns", () => {
    const doc = parseSvg('<svg viewBox="0 0 4 4"><g id="a"><rect width="1" height="1"/></g></svg>');
    expect(doc.layers.map((layer) => layer.id)).toEqual(["a"]);
  });

  it("rewrites URL() references case-insensitively", () => {
    const doc = parseSvg(makeSvg('<defs><linearGradient id="p" gradientUnits="objectBoundingBox"/><linearGradient id="p" gradientUnits="userSpaceOnUse"/></defs><g id="a" style="fill:URL(#p)"/>'));
    const xml = serialize(doc.root);
    expect(xml).toContain("url(#p-2)");
    expect(xml).not.toContain("URL(#p)");
  });

  it("parseSvg rejects malformed XML and non-svg roots with code SVG_INVALID", () => {
    const attempts = ["<svg><g></svg>", "", "<div><span /></div>", "<html><body>x</body></html>"];
    for (const bad of attempts) {
      let caught: unknown;
      try {
        parseSvg(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { code?: string }).code).toBe("SVG_INVALID");
    }
  });
});

describe("extractSvgLayer", () => {
  it("[DATA-05] keeps the resource closure (defs/style/gradient/filter/clipPath/mask/symbol)", () => {
    const svg = makeSvg(
      "<defs>" +
        '<linearGradient id="grad"><stop offset="0" stop-color="#f00"/></linearGradient>' +
        '<filter id="blur"><feGaussianBlur stdDeviation="1"/></filter>' +
        '<clipPath id="clip"><rect width="3" height="3"/></clipPath>' +
        '<mask id="mask"><rect width="1" height="1" fill="white"/></mask>' +
        '<symbol id="sym"><circle r="1"/></symbol>' +
        "</defs>" +
        '<style>.grad{fill:url(#grad)}</style>' +
        '<g id="keep"><rect class="grad" filter="url(#blur)" clip-path="url(#clip)" mask="url(#mask)" width="10" height="10"/><use href="#sym"/></g>' +
        '<g id="drop"><text>DROP_ME</text></g>',
      'viewBox="0 0 20 20" width="20" height="20" preserveAspectRatio="xMidYMid meet"'
    );
    const out = extractSvgLayer(svg, "keep");
    for (const needle of [
      "<defs",
      "linearGradient",
      "<style",
      "<filter",
      "<clipPath",
      "<mask",
      "<symbol",
      'viewBox="0 0 20 20"',
      'width="20"',
      'height="20"',
      'preserveAspectRatio="xMidYMid meet"',
    ]) {
      expect(out).toContain(needle);
    }
    expect(out).toContain("url(#grad)");
    expect(out).not.toContain("DROP_ME");
    expect(out).not.toContain('id="drop"');
  });

  it("accepts an SvgDocument, does not mutate it, and throws for a missing layer", () => {
    const svg = makeSvg('<g id="a"><rect width="1" height="1"/></g><g id="b"><circle r="1"/></g>');
    const doc = parseSvg(svg);
    const before = serialize(doc.root);
    const fromDoc = extractSvgLayer(doc, "a");
    const fromText = extractSvgLayer(svg, "a");
    expect(fromDoc).toBe(fromText);
    expect(serialize(doc.root)).toBe(before);
    let caught: unknown;
    try {
      extractSvgLayer(svg, "missing");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: string }).code).toBe("SVG_INVALID");
  });

  it("extracted layers are sanitized", () => {
    const svg = makeSvg('<g id="safe"><rect width="1" height="1" onclick="alert(1)"/></g><script>alert(1)</script>');
    const out = extractSvgLayer(svg, "safe");
    expect(out).not.toMatch(/script|onclick|alert/i);
    expect(out).toContain("<rect");
  });
});

describe("serializeSvgWithHidden / getSvgLayerPreview", () => {
  const svg = makeSvg(
    '<defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs>' +
      '<g id="a"><rect width="1" height="1"/><text>alpha-layer</text></g>' +
      '<g id="b"><circle r="1"/><text>beta-layer</text></g>' +
      '<g id="c"><path d="M0 0"/><text>gamma-layer</text></g>'
  );

  it("[DATA-05] hides only listed layers and serializes from a clone without mutating doc", () => {
    const doc = parseSvg(svg);
    const before = serialize(doc.root);
    const out = serializeSvgWithHidden(doc, new Set(["b"]));
    expect(out).not.toContain("beta-layer");
    expect(out).not.toContain('id="b"');
    expect(out).toContain("alpha-layer");
    expect(out).toContain("gamma-layer");
    expect(out).toContain("<defs");
    expect(out).toContain("linearGradient");
    expect(serialize(doc.root)).toBe(before);
    expect(serializeSvgWithHidden(doc, new Set(["b"])).length).toBe(out.length);
    expect(serialize(doc.root)).toBe(before);
    const all = serializeSvgWithHidden(doc, new Set(["a", "b", "c"]));
    expect(all).not.toContain("alpha-layer");
    expect(all).not.toContain("beta-layer");
    expect(all).not.toContain("gamma-layer");
    expect(all).toContain("<defs");
  });

  it("caches hidden-set serialization as a two-entry LRU and evicts the least recent set", () => {
    const doc = parseSvg(svg);
    const spy = vi.spyOn(XMLSerializer.prototype, "serializeToString");
    const a1 = serializeSvgWithHidden(doc, new Set(["a"]));
    expect(serializeSvgWithHidden(doc, new Set(["a"]))).toBe(a1);
    expect(spy).toHaveBeenCalledTimes(1);
    const b = serializeSvgWithHidden(doc, new Set(["b"]));
    expect(b).not.toContain("beta-layer");
    expect(serializeSvgWithHidden(doc, new Set(["a"]))).toBe(a1);
    expect(spy).toHaveBeenCalledTimes(2);
    serializeSvgWithHidden(doc, new Set(["c"]));
    expect(spy).toHaveBeenCalledTimes(3);
    serializeSvgWithHidden(doc, new Set(["b"]));
    expect(spy).toHaveBeenCalledTimes(4);
    expect(serializeSvgWithHidden(doc, new Set(["a"]))).toBe(a1);
    expect(spy).toHaveBeenCalledTimes(5);
    const ab = serializeSvgWithHidden(doc, new Set(["a", "b"]));
    expect(serializeSvgWithHidden(doc, new Set(["b", "a"]))).toBe(ab);
    expect(spy).toHaveBeenCalledTimes(6);
    const empty = serializeSvgWithHidden(doc, new Set());
    expect(serializeSvgWithHidden(doc, new Set(["not-a-layer"]))).toBe(empty);
    expect(spy).toHaveBeenCalledTimes(7);
  });

  it("toggling hidden layers and the preview path never reparses the document", () => {
    const spy = vi.spyOn(DOMParser.prototype, "parseFromString");
    const doc = parseSvg(svg);
    expect(spy).toHaveBeenCalledTimes(1);
    const hiddenA = serializeSvgWithHidden(doc, new Set(["a"]));
    const hiddenB = serializeSvgWithHidden(doc, new Set(["b"]));
    expect(getSvgLayerPreview(doc, new Set(["c"])).text).not.toContain("gamma-layer");
    expect(serializeSvgWithHidden(doc, new Set(["a"]))).toBe(hiddenA);
    expect(serializeSvgWithHidden(doc, new Set(["b"]))).toBe(hiddenB);
    expect(spy).toHaveBeenCalledTimes(1);
    const blob = renderSvgBlob(hiddenB);
    expect(blob.type).toBe("image/svg+xml");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("getSvgLayerPreview returns cached text plus the layer list", () => {
    const doc = parseSvg(svg);
    const hidden = new Set(["c"]);
    const preview = getSvgLayerPreview(doc, hidden);
    expect(preview.text).toContain("alpha-layer");
    expect(preview.text).not.toContain("gamma-layer");
    expect(preview.layers).toBe(doc.layers);
    expect(preview.layers.map((layer) => layer.id)).toEqual(["a", "b", "c"]);
    expect(getSvgLayerPreview(doc, hidden)).toBe(preview);
    expect(preview.text).toBe(serializeSvgWithHidden(doc, hidden));
  });
});

describe("sanitizeSvg", () => {
  it("[DATA-16] sanitize removes scripts, event handlers, foreignObject and javascript/external urls", () => {
    const out = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script><a href="javascript:alert(1)"><rect width="1" height="1"/></a><image href="https://evil.example/x.png"/><foreignObject><div>x</div></foreignObject><use href="#ok"/></svg>'
    );
    expect(out).not.toMatch(/script|onload|javascript:|foreignObject|https:\/\/evil/);
    expect(out).toContain("#ok");
  });

  it("[DATA-16] strips event attrs, external href/src/url(), style @import and dangerous data urls", () => {
    const dirty =
      '<svg ' + NS + ' xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">' +
      "<script>alert('x')</script>" +
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">evil</div></foreignObject>' +
      '<defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs>' +
      "<style>@import url(https://evil.example/a.css); .a{fill:url(#g)} .b{fill:url(https://evil.example/x.svg#p)}</style>" +
      '<g onclick="alert(2)" style="fill:url(https://evil.example/p.png)">' +
      '<a href="javascript:alert(3)"><rect class="a" width="4" height="4" onmouseover="alert(4)"/></a>' +
      '<image href="https://evil.example/x.png" width="4" height="4"/>' +
      '<use xlink:href="//evil.example/use.svg#id"/>' +
      '<use href="#g"/>' +
      '<image href="data:image/png;base64,AAAA" width="1" height="1"/>' +
      '<image href="data:text/html,hello" width="1" height="1"/>' +
      '<rect src="https://evil.example/src.png" width="2" height="2"/>' +
      '<rect fill="url(https://evil.example/p)" width="2" height="2"/>' +
      "</g>" +
      "</svg>";
    const out = sanitizeSvg(dirty);
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toMatch(/foreignObject/i);
    expect(out).not.toMatch(/onload|onclick|onmouseover/i);
    expect(out).not.toMatch(/javascript:/i);
    expect(out).not.toMatch(/evil\.example/);
    expect(out).not.toMatch(/data:text\/html/i);
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out).toContain("data:image/png;base64,AAAA");
    expect(out).toContain("url(#g)");
    expect(out).toContain('href="#g"');
    expect(out).toContain("xmlns:xlink");
  });

  it("fails closed on CSS escape obfuscation in style blocks and attributes", () => {
    const escapedUrl = "u\\72l(https://evil.example/escaped.svg#p)";
    const out = sanitizeSvg(
      makeSvg(
        '<style>@\\69mport "https://evil.example/a.css"; .a{fill:red}</style>' +
          "<style>.b{fill:" + escapedUrl + "}</style>" +
          '<rect id="a" style="fill:' + escapedUrl + '"/>' +
          '<rect id="b" fill="' + escapedUrl + '"/>'
      )
    );
    expect(out).not.toMatch(/evil\.example|@import|@\\69/i);
    expect(out).not.toContain("\\72l");
    expect(out).not.toContain(".a{fill:red}");
    expect(out).not.toContain("style=");
  });

  it("normalizes comment-obfuscated CSS before stripping @import and filtering url()", () => {
    const out = sanitizeSvg(
      makeSvg(
        '<style>@im/**/port "https://evil.example/a.css"; .safe{fill:red}</style>' +
          '<rect id="a" style="fill:url/**/(https://evil.example/x.svg#p)"/>' +
          '<rect id="b" style="fill:u/**/rl(https://evil.example/y.svg#p)"/>'
      )
    );
    expect(out).not.toMatch(/evil\.example|@import|@im/i);
    expect(out).toContain(".safe{fill:red}");
    expect(out).toContain("fill:none");
  });

  it("strips SMIL animation elements that could rewrite URLs or event attributes", () => {
    const out = sanitizeSvg(
      makeSvg(
        '<a id="link" href="#ok"><text>go</text>' +
          '<animate attributeName="href" values="https://evil.example/page" dur="1s"/>' +
          '<set attributeName="onclick" to="alert(1)"/></a>' +
          '<rect width="2" height="2">' +
          '<animateTransform attributeName="transform" type="rotate" from="0" to="90"/>' +
          '<animateMotion path="M0 0 L10 10"/>' +
          '<animateColor attributeName="fill" from="red" to="blue"/>' +
          '<discard begin="1s"/>' +
          "</rect>"
      )
    );
    expect(out).not.toMatch(/<animate|<set|<discard/i);
    expect(out).not.toMatch(/evil\.example|attributeName|onclick/i);
    expect(out).toContain('href="#ok"');
  });

  it("strips DOCTYPE/entity declarations and is idempotent", () => {
    const withDoctype =
      '<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>' +
      '<svg ' + NS + '><text>hello &amp; bye</text><g id="a"><rect width="1" height="1"/></g></svg>';
    const out = sanitizeSvg(withDoctype);
    expect(out).not.toMatch(/<!DOCTYPE|<!ENTITY/i);
    expect(out).toContain("hello &amp; bye");
    expect(sanitizeSvg(out)).toBe(out);
    const simpleDoctype = sanitizeSvg('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">' + makeSvg('<g id="x"><rect/></g>'));
    expect(simpleDoctype).not.toMatch(/DOCTYPE/i);
    expect(simpleDoctype).toContain("<rect");
  });

  it("drops srcset and sanitizes a dangerous root element", () => {
    const out = sanitizeSvg(makeSvg('<image href="data:image/png;base64,AAAA" srcset="data:image/png;base64,AAAA 1x, https://evil.example/x 2x" width="1" height="1"/>'));
    expect(out).not.toContain("srcset=");
    expect(out).not.toContain("evil.example");
    expect(out).toContain("data:image/png;base64,AAAA");
    const scriptOnly = sanitizeSvg("<script>alert(1)</script>");
    expect(scriptOnly).not.toMatch(/script|alert/i);
  });

  it("accepts Document and Element input without mutating the originals", () => {
    const dirty = makeSvg('<g id="a" onclick="alert(1)"><rect width="1" height="1"/></g><script>x</script>');
    const doc = new DOMParser().parseFromString(dirty, "image/svg+xml");
    const beforeDoc = serialize(doc.documentElement);
    const out = sanitizeSvg(doc);
    expect(out).not.toMatch(/script|onclick/i);
    expect(serialize(doc.documentElement)).toBe(beforeDoc);
    const el = doc.documentElement;
    const outEl = sanitizeSvg(el);
    expect(outEl).not.toMatch(/script|onclick/i);
    expect(serialize(el)).toBe(beforeDoc);
  });

  it("throws a SVG_INVALID-coded error for malformed markup", () => {
    let caught: unknown;
    try {
      sanitizeSvg("<svg><g></svg>");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: string }).code).toBe("SVG_INVALID");
  });
});

describe("renderSvgBlob and parseSvgCached", () => {
  it("renderSvgBlob returns a sanitized image/svg+xml Blob", async () => {
    const blob = renderSvgBlob(
      makeSvg('<script>alert("x")</script><g id="a"><rect width="1" height="1"/></g>')
    );
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("image/svg+xml");
    const text = await blob.text();
    expect(text).not.toMatch(/script/i);
    expect(text).toContain("<rect");
    const doc = parseSvg(makeSvg('<g id="a"><rect width="1" height="1"/></g>'));
    const safe = serializeSvgWithHidden(doc, new Set());
    const again = renderSvgBlob(safe);
    expect(await again.text()).toBe(safe);
  });

  it("bounds the recently sanitized output shortcut and reparses after eviction", () => {
    const doc = parseSvg(
      makeSvg(
        '<defs><linearGradient id="g"/></defs><g id="a"><text>alpha-layer</text></g>' +
          '<g id="b"><text>beta-layer</text></g><g id="c"><text>gamma-layer</text></g>'
      )
    );
    const ids = doc.layers.map((layer) => layer.id);
    const outputs: string[] = [];
    for (let mask = 0; mask < 8; mask += 1) {
      const hidden = new Set(ids.filter((_, index) => (mask & (1 << index)) !== 0));
      outputs.push(serializeSvgWithHidden(doc, hidden));
    }
    const spy = vi.spyOn(DOMParser.prototype, "parseFromString");
    const oldest = renderSvgBlob(outputs[0]);
    expect(oldest.type).toBe("image/svg+xml");
    expect(spy).toHaveBeenCalledTimes(1);
    const newest = renderSvgBlob(outputs[outputs.length - 1]);
    expect(newest.type).toBe("image/svg+xml");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("[UI-15] parseSvgCached coalesces concurrent loads per key and caches the parsed document", async () => {
    const key = cacheKey("single-flight");
    let resolveLoad: (text: string) => void = () => {};
    const load = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveLoad = resolve;
        })
    );
    const p1 = parseSvgCached(key, load);
    const p2 = parseSvgCached(key, load);
    expect(load).toHaveBeenCalledTimes(1);
    resolveLoad(makeSvg('<g id="one"><rect width="1" height="1"/></g>'));
    const [d1, d2] = await Promise.all([p1, p2]);
    expect(d1).toBe(d2);
    expect(d1.layers[0].id).toBe("one");
    const loadAgain = vi.fn(async () => makeSvg("<g/>"));
    expect(await parseSvgCached(key, loadAgain)).toBe(d1);
    expect(loadAgain).not.toHaveBeenCalled();
  });

  it("parseSvgCached keeps at most the 8 most recently used entries", async () => {
    const keys = Array.from({ length: 8 }, (_, i) => cacheKey("lru-" + i));
    const loads = keys.map(() => vi.fn(async () => makeSvg('<g id="x"><rect width="1" height="1"/></g>')));
    for (let i = 0; i < 8; i += 1) {
      await parseSvgCached(keys[i], loads[i]);
    }
    await parseSvgCached(keys[0], loads[0]);
    expect(loads[0]).toHaveBeenCalledTimes(1);
    const key8 = cacheKey("lru-8");
    const load8 = vi.fn(async () => makeSvg('<g id="y"><rect width="1" height="1"/></g>'));
    await parseSvgCached(key8, load8);
    await parseSvgCached(keys[1], loads[1]);
    expect(loads[1]).toHaveBeenCalledTimes(2);
    await parseSvgCached(keys[0], loads[0]);
    expect(loads[0]).toHaveBeenCalledTimes(1);
  });

  it("parseSvgCached does not cache load failures or parse failures", async () => {
    const key = cacheKey("retry");
    let attempt = 0;
    const load = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("network down");
      return makeSvg('<g id="ok"><rect width="1" height="1"/></g>');
    });
    await expect(parseSvgCached(key, load)).rejects.toThrow("network down");
    const doc = await parseSvgCached(key, load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(doc.layers[0].id).toBe("ok");
    const badKey = cacheKey("bad-xml");
    const badLoad = vi.fn(async () => "<svg><g></svg>");
    await expect(parseSvgCached(badKey, badLoad)).rejects.toMatchObject({ code: "SVG_INVALID" });
    const goodLoad = vi.fn(async () => makeSvg('<g id="fixed"><rect width="1" height="1"/></g>'));
    const fixed = await parseSvgCached(badKey, goodLoad);
    expect(goodLoad).toHaveBeenCalledTimes(1);
    expect(fixed.layers[0].id).toBe("fixed");
  });
});
