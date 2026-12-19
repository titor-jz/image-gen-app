// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PromptGuide } from "@/components/input/PromptGuide";
import { PROMPT_GUIDE } from "@/lib/core/prompts";
import { MAX_PROMPT_CHARS } from "@/lib/core/rules";

const WHAT =
  "写清「画什么、在什么场景、什么风格」：主体 + 动作/环境 + 风格/光线/画幅。一句话到几句话即可，越具体越接近你想要的画面。";
const FORBIDDEN = [
  "色情、裸露、性暗示",
  "暴力、血腥、自残、恐怖",
  "涉及未成年人的任何不当内容",
  "政治敏感人物、事件，或对国家象征的不当使用",
  "仇恨、歧视、侮辱特定群体",
  "真实人物肖像 / 名人形象（代言、误导性使用）",
  "违禁品、武器制造、毒品",
  "他人隐私信息（证件、住址、联系方式）",
];
const NOTE = "以上为常见拒绝类别；上游服务商可能还有自己的审核词表，命中时会直接返回失败而不会出图。";
const LENGTH_TAIL =
  "上限 2000 字（含标点与空格）；引用参考图打 @ 从列表里选，会插入「图1」「图2」这样的序号（比文件名短，也不会认错）。";

afterEach(cleanup);

describe("PromptGuide", () => {
  it("is collapsed by default and expands when the summary is clicked", () => {
    const { container } = render(<PromptGuide />);
    const details = container.querySelector("details") as HTMLDetailsElement;
    const summary = container.querySelector("summary") as HTMLElement;
    expect(details).toBeTruthy();
    expect(summary).toBeTruthy();
    expect(summary.textContent).toBe("创作须知");
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
  });

  it("renders the migrated what, length and note copy verbatim", () => {
    const { container } = render(<PromptGuide />);
    fireEvent.click(screen.getByText("创作须知"));
    const paragraphs = Array.from(container.querySelectorAll("p")).map((p) => p.textContent);
    expect(paragraphs).toContain(`写什么：${PROMPT_GUIDE.what}`);
    expect(paragraphs).toContain(`长度：${LENGTH_TAIL}`);
    expect(paragraphs).toContain(PROMPT_GUIDE.note);
    expect(paragraphs).toContain(`长度：${"上限 " + MAX_PROMPT_CHARS} 字（含标点与空格）；引用参考图打 @ 从列表里选，会插入「图1」「图2」这样的序号（比文件名短，也不会认错）。`);
    expect(MAX_PROMPT_CHARS).toBe(2000);
    expect(screen.getByText("禁止内容：")).toBeTruthy();
  });

  it("renders all eight forbidden items in order with the middle-dot prefix", () => {
    const { container } = render(<PromptGuide />);
    fireEvent.click(screen.getByText("创作须知"));
    const items = Array.from(container.querySelectorAll("li")).map((li) => li.textContent);
    expect(items).toEqual(FORBIDDEN.map((item) => `· ${item}`));
    expect(items).toHaveLength(8);
    expect(PROMPT_GUIDE.forbidden).toHaveLength(8);
  });

  it("exports the literal PROMPT_GUIDE copy from lib/core/prompts", () => {
    expect(PROMPT_GUIDE.what).toBe(WHAT);
    expect(PROMPT_GUIDE.forbidden).toEqual(FORBIDDEN);
    expect(PROMPT_GUIDE.note).toBe(NOTE);
    expect([...PROMPT_GUIDE.forbidden]).toEqual(FORBIDDEN);
  });

  it("passes className through to the details element and renders all copy from PROMPT_GUIDE", () => {
    const { container } = render(<PromptGuide className="mt-4 guide-extra" />);
    const details = container.querySelector("details") as HTMLDetailsElement;
    expect(details.className).toContain("mt-4 guide-extra");
    expect(details.textContent).toContain(PROMPT_GUIDE.what);
    expect(details.textContent).toContain(PROMPT_GUIDE.note);
    for (const item of PROMPT_GUIDE.forbidden) {
      expect(details.textContent).toContain(`· ${item}`);
    }
  });
});
