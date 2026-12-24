import { describe, expect, it } from "vitest";
import { assembleBananaPrompt, assembleStandardPrompt, serverPromptLength } from "@/lib/core/prompts";

const LEGEND =
  "参考图按上传顺序编号：第1张=图1，第2张=图2。提示词中的「图N」即指编号为图N的那张参考图。";
const SUBJECT_2 =
  "本次只需要修改图2（第2张），其余参考图只作参考，保持原样不要修改。";
const SUBJECT_1 =
  "本次只需要修改图1（第1张），其余参考图只作参考，保持原样不要修改。";
const GIF_PREFIX = "生成无缝循环的GIF动图：";
const GIF_SUFFIX = "，画面包含持续的循环动态动作，帧与帧之间连续变化";

describe("standard prompt assembly", () => {
  it("[SRV-35] assembles standard legend, subject line and GIF wrapper verbatim", () => {
    expect(assembleStandardPrompt("把图2换成猫", { labels: [1, 2], primaryRef: 2, format: "static" })).toBe(
      LEGEND + SUBJECT_2 + "把图2换成猫",
    );
    expect(assembleStandardPrompt("猫", { labels: [], primaryRef: null, format: "gif" })).toBe(
      GIF_PREFIX + "猫" + GIF_SUFFIX,
    );
    expect(assembleStandardPrompt("把图2换成猫", { labels: [1, 2], primaryRef: 2, format: "gif" })).toBe(
      LEGEND + SUBJECT_2 + GIF_PREFIX + "把图2换成猫" + GIF_SUFFIX,
    );
  });

  it("infers a single mentioned image when primaryRef is absent and wraps only the raw prompt for GIF", () => {
    expect(assembleStandardPrompt("把图2换成猫", { labels: [1, 2], primaryRef: null, format: "static" })).toBe(
      LEGEND + SUBJECT_2 + "把图2换成猫",
    );
    expect(assembleStandardPrompt("把图2换成猫", { labels: [1, 2], primaryRef: null, format: "gif" })).toBe(
      LEGEND + SUBJECT_2 + GIF_PREFIX + "把图2换成猫" + GIF_SUFFIX,
    );
    expect(assembleStandardPrompt("把图1和图2合并", { labels: [1, 2], primaryRef: null, format: "static" })).toBe(
      LEGEND + "把图1和图2合并",
    );
    expect(assembleStandardPrompt("把图9换成猫", { labels: [1, 2], primaryRef: null, format: "static" })).toBe(
      LEGEND + "把图9换成猫",
    );
  });

  it("gives primaryRef priority over a conflicting single mention", () => {
    expect(assembleStandardPrompt("把图1换成猫", { labels: [1, 2], primaryRef: 2, format: "static" })).toBe(
      LEGEND + SUBJECT_2 + "把图1换成猫",
    );
    expect(assembleStandardPrompt("把图1换成猫", { labels: [1, 2], primaryRef: 1, format: "static" })).toBe(
      LEGEND +
        "本次只需要修改图1（第1张），其余参考图只作参考，保持原样不要修改。" +
        "把图1换成猫",
    );
  });

  it("ignores a primaryRef outside refLabels and can fall back to a single mention", () => {
    expect(assembleStandardPrompt("猫", { labels: [1, 2], primaryRef: 99, format: "static" })).toBe(
      LEGEND + "猫",
    );
    expect(assembleStandardPrompt("把图2换成猫", { labels: [1, 2], primaryRef: 99, format: "static" })).toBe(
      LEGEND + SUBJECT_2 + "把图2换成猫",
    );
  });

  it("keeps old subset/non-identity labels in legend order and resolves the upload position", () => {
    expect(assembleStandardPrompt("把图4换成猫", { labels: [2, 4], primaryRef: 4, format: "static" })).toBe(
      "参考图按上传顺序编号：第1张=图2，第2张=图4。提示词中的「图N」即指编号为图N的那张参考图。" +
        "本次只需要修改图4（第2张），其余参考图只作参考，保持原样不要修改。" +
        "把图4换成猫",
    );
  });

  it("does not emit a legend for zero or one label and leaves static/svg prompts unwrapped", () => {
    const raw = "把图1换成猫";
    expect(assembleStandardPrompt(raw, { labels: [1], primaryRef: 1, format: "static" })).toBe(raw);
    expect(assembleStandardPrompt(raw, { labels: [], primaryRef: null, format: "static" })).toBe(raw);
    expect(assembleStandardPrompt(raw, { labels: [1, 2], primaryRef: null, format: "svg" })).toBe(
      LEGEND + SUBJECT_1 + raw,
    );
    expect(assembleStandardPrompt(raw, { labels: [1, 2], primaryRef: null, format: "static" })).not.toContain(
      "生成无缝循环的GIF动图：",
    );
  });

  it("[SRV-07] counts only the raw prompt with UTF-16 length", () => {
    expect(serverPromptLength("成".repeat(2000))).toBe(2000);
    expect(serverPromptLength("😀")).toBe(2);
    expect(serverPromptLength("")).toBe(0);
  });
});

describe("banana prompt assembly", () => {
  it("[SRV-07] assembles legend, brand and mask prefixes in order and only counts the raw prompt", () => {
    const s = assembleBananaPrompt("改成红色", {
      labels: [1, 2],
      hasMask: true,
      brandColor: "#bb800c",
      brandFont: " Noto Sans ",
    });
    expect(s).toBe(
      "参考图共2张，按顺序编号：第1张=图1，第2张=图2。提示词里的「图N」指第N张图。\n\n" +
        "品牌规范：主色 #BB800C；字体 Noto Sans；所有元素与文字必须严格遵循该规范。\n\n" +
        "只修改蒙版白色区域覆盖的部分；蒙版黑色区域必须与原图完全一致。" +
        "改成红色",
    );
    expect(s.startsWith(
      "参考图共2张，按顺序编号：第1张=图1，第2张=图2。提示词里的「图N」指第N张图。\n\n" +
        "品牌规范：主色 #BB800C；字体 Noto Sans；所有元素与文字必须严格遵循该规范。\n\n" +
        "只修改蒙版白色区域覆盖的部分；蒙版黑色区域必须与原图完全一致。",
    )).toBe(true);
    expect(serverPromptLength("成".repeat(2000))).toBe(2000);
  });

  it("returns the raw prompt untouched without refs or prefixes", () => {
    expect(assembleBananaPrompt("改成红色", { labels: [], hasMask: false })).toBe("改成红色");
  });

  it("adds the banana legend whenever labels are present, preserving submitted label numbers", () => {
    expect(assembleBananaPrompt("改了", { labels: [2, 4], hasMask: false })).toBe(
      "参考图共2张，按顺序编号：第1张=图2，第2张=图4。提示词里的「图N」指第N张图。\n\n改了",
    );
    expect(assembleBananaPrompt("改了", { labels: [1], hasMask: false })).toBe(
      "参考图共1张，按顺序编号：第1张=图1。提示词里的「图N」指第N张图。\n\n改了",
    );
  });

  it("validates brand color and trims font, including only the present parts", () => {
    expect(assembleBananaPrompt("x", { labels: [], hasMask: false, brandColor: "#a1b2c3" })).toBe(
      "品牌规范：主色 #A1B2C3；所有元素与文字必须严格遵循该规范。\n\nx",
    );
    expect(assembleBananaPrompt("x", { labels: [], hasMask: false, brandFont: "  Noto Sans  " })).toBe(
      "品牌规范：字体 Noto Sans；所有元素与文字必须严格遵循该规范。\n\nx",
    );
    expect(assembleBananaPrompt("x", { labels: [], hasMask: false, brandColor: "red", brandFont: "   " })).toBe("x");
    expect(assembleBananaPrompt("x", { labels: [], hasMask: false, brandColor: "#abc", brandFont: "Inter" })).toBe(
      "品牌规范：字体 Inter；所有元素与文字必须严格遵循该规范。\n\nx",
    );
    expect(assembleBananaPrompt("x", { labels: [], hasMask: false, brandColor: " #a1b2c3 " })).toBe("x");
  });

  it("adds the mask sentence directly before the raw prompt without trailing newlines", () => {
    expect(assembleBananaPrompt("改成红色", { labels: [], hasMask: true })).toBe(
      "只修改蒙版白色区域覆盖的部分；蒙版黑色区域必须与原图完全一致。改成红色",
    );
    expect(assembleBananaPrompt("改成红色", { labels: [1], hasMask: true })).toBe(
      "参考图共1张，按顺序编号：第1张=图1。提示词里的「图N」指第N张图。\n\n" +
        "只修改蒙版白色区域覆盖的部分；蒙版黑色区域必须与原图完全一致。改成红色",
    );
  });
});
