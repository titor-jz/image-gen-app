import { expect, test } from "@playwright/test";
import { createMockUpstream, type MockUpstream } from "../helpers/mockUpstream";
import { seedApp } from "./helpers";

let upstream: MockUpstream;
const MIXED_MODELS = {
  data: [{ id: "gpt-image-2" }, { id: "gpt-image-2.6-flare" }, { id: "gemini-nano-banana-3" }],
};

function generationRequests(): number {
  return upstream.requests.filter((r) => r.method === "POST" && (r.url.startsWith("/v1/images/") || r.url.includes(":generateContent"))).length;
}

test.beforeEach(async () => {
  upstream = await createMockUpstream();
  upstream.setRoute("/v1/models", { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(MIXED_MODELS) });
});

test.afterEach(async () => {
  await upstream.close();
});

const typedProfiles = () => [
  { id: "gpt-node", name: "GPT 节点", baseUrl: `${upstream.baseUrl}/v1`, apiKey: "sk-gpt", proxyUrl: "", kind: "gpt" as const },
  { id: "banana-node", name: "香蕉节点", baseUrl: `${upstream.baseUrl}/v1`, apiKey: "sk-banana", proxyUrl: "", kind: "banana" as const },
];

test("typed GPT and banana nodes gate models and formats, and mode switches auto-select the first matching node", async ({ page }) => {
  await seedApp(page, { profiles: typedProfiles(), activeId: "gpt-node", settings: { defaultModel: "gpt-image-2", mode: "standard" } });
  const params = page.getByLabel("当前参数");
  const model = page.getByRole("combobox", { name: "模型" });
  const switcher = page.getByRole("combobox", { name: "切换节点" });
  await expect(page.getByRole("button", { name: "GPT", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(params).toContainText("GPT 模式");
  await expect(params).toContainText("模型 gpt-image-2");
  await expect(switcher).toHaveText("GPT 节点");
  await model.click();
  await expect(page.getByRole("listbox", { name: "模型" }).getByRole("option")).toHaveText(["gpt-image-2", "gpt-image-2.6-flare"]);
  await page.getByRole("option", { name: "gpt-image-2", exact: true }).click();
  await page.getByRole("combobox", { name: "格式" }).click();
  await expect(page.getByRole("listbox", { name: "格式" }).getByRole("option")).toHaveText(["静图", "GIF 动图", "SVG 矢量图"]);
  await page.getByRole("option", { name: "SVG 矢量图", exact: true }).click();
  await page.getByLabel("提示词").fill("只在对应类型的节点上生成");

  await page.getByRole("button", { name: "香蕉", exact: true }).click();
  await expect(page.getByRole("button", { name: "香蕉", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(switcher).toHaveText("香蕉节点");
  await expect(model).toHaveText("gemini-nano-banana-3");
  await expect(page.getByRole("combobox", { name: "格式" })).toHaveCount(0);
  await expect(params).toContainText("香蕉模式");
  await expect(params).toContainText("模型 gemini-nano-banana-3");
  await expect(params).toContainText("节点 香蕉节点");
  await switcher.click();
  await expect(page.getByRole("listbox", { name: "切换节点" }).getByRole("option")).toHaveText(["香蕉节点"]);
  await page.keyboard.press("Escape");
  await model.click();
  await expect(page.getByRole("listbox", { name: "模型" }).getByRole("option")).toHaveText(["gemini-nano-banana-3"]);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "GPT", exact: true }).click();
  await expect(switcher).toHaveText("GPT 节点");
  await expect(model).toHaveText("gpt-image-2");
  await expect(params).toContainText("GPT 模式");
  await expect(params).toContainText("模型 gpt-image-2");
  await expect(params).toContainText("节点 GPT 节点");
  await switcher.click();
  await expect(page.getByRole("listbox", { name: "切换节点" }).getByRole("option")).toHaveText(["GPT 节点"]);
  await page.keyboard.press("Escape");
  await page.getByRole("combobox", { name: "格式" }).click();
  await expect(page.getByRole("listbox", { name: "格式" }).getByRole("option")).toHaveText(["静图", "GIF 动图", "SVG 矢量图"]);
  await page.keyboard.press("Escape");
  expect(generationRequests()).toBe(0);
  expect(upstream.requests.every((r) => r.method === "GET" && r.url === "/v1/models")).toBe(true);

  await page.getByRole("combobox", { name: "格式" }).click();
  await expect(page.getByRole("listbox", { name: "格式" }).getByRole("option")).toHaveText(["静图", "GIF 动图", "SVG 矢量图"]);
  await page.keyboard.press("Escape");
  expect(generationRequests()).toBe(0);
  expect(upstream.requests.every((r) => r.method === "GET" && r.url === "/v1/models")).toBe(true);
});

test("a GPT node without an animatable or SVG model only offers static output", async ({ page }) => {
  upstream.setRoute("/v1/models", { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ data: [{ id: "gpt-image-2" }, { id: "gemini-nano-banana-3" }] }) });
  await seedApp(page, {
    profiles: [{ id: "gpt-basic", name: "基础 GPT 节点", baseUrl: `${upstream.baseUrl}/v1`, apiKey: "sk-gpt", kind: "gpt" }],
    settings: { defaultModel: "gpt-image-2", mode: "standard" },
  });
  const format = page.getByRole("combobox", { name: "格式" });
  await expect(format).toHaveText("静图");
  await format.click();
  await expect(page.getByRole("listbox", { name: "格式" }).getByRole("option")).toHaveText(["静图"]);
  await expect(page.getByRole("option", { name: "GIF 动图" })).toHaveCount(0);
  await expect(page.getByRole("option", { name: "SVG 矢量图" })).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("settings splits GPT and banana nodes into two horizontal tabs while legacy nodes appear in both", async ({ page }) => {
  await seedApp(page, {
    profiles: [...typedProfiles(), { id: "legacy-node", name: "旧节点", baseUrl: `${upstream.baseUrl}/v1`, apiKey: "sk-legacy", proxyUrl: "" }],
    activeId: "gpt-node",
  });
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  const tabs = dialog.getByRole("tablist", { name: "设置分类" }).getByRole("tab");
  await expect(tabs).toHaveText(["GPT生图节点", "香蕉生图节点", "提示词优化"]);
  const tops = await tabs.evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
  await expect(dialog.getByRole("tab", { name: "GPT生图节点" })).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByRole("button", { name: /^GPT 节点/ })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "添加 GPT 节点" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /^香蕉节点/ })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "添加香蕉节点" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /^旧节点/ })).toBeVisible();
  await expect(dialog.getByLabel("节点类型")).toHaveCount(0);
  await dialog.getByRole("tab", { name: "香蕉生图节点" }).click();
  await expect(dialog.getByRole("tab", { name: "香蕉生图节点" })).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByRole("button", { name: /^香蕉节点/ })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "添加香蕉节点" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /^GPT 节点/ })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "添加 GPT 节点" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /^旧节点/ })).toBeVisible();
  await expect(dialog.getByLabel("节点类型")).toHaveCount(0);
  await expect(dialog.getByLabel("名称")).toHaveValue("香蕉节点");
});
