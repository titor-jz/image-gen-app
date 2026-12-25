import { readFile } from "node:fs/promises";
import { test, expect, type Download } from "@playwright/test";
import { unzipSync } from "fflate";
import { createMockUpstream, type MockUpstream } from "../helpers/mockUpstream";
import { generateAndWait, gifBytes, imageDataUrl, openHistory, pngBytes, pngRgbaBytes, readIndexedDb, seedApp, svgText } from "./helpers";

let upstream: MockUpstream;

const MODELS = {
  data: [
    { id: "gpt-image-2" },
    { id: "gpt-image-1" },
    { id: "gpt-image-2.6-flare" },
    { id: "gemini-nano-banana-3" },
  ],
};

function bananaResponse(parts: Array<{ mimeType: string; data: string }>) {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ candidates: [{ content: { parts: parts.map((part) => ({ inlineData: part })) } }] }),
  };
}

async function pickOption(page: import("@playwright/test").Page, combo: string, option: string) {
  await page.getByRole("combobox", { name: combo }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test.beforeEach(async () => {
  upstream = await createMockUpstream();
  upstream.setRoute("/v1/models", { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(MODELS) });
});

test.afterEach(async () => {
  await upstream.close();
});

test("model compare renders two results under a compare group banner", async ({ page }) => {
  const pngA = pngBytes(64, 64, [238, 59, 48]);
  const pngB = pngBytes(64, 64, [20, 120, 220]);
  upstream.setRoute("/v1/images/generations/async", (req, res) => {
    const body = JSON.parse(new TextDecoder().decode(req.body)) as { model: string };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ task_id: `task-${body.model}` }));
  });
  for (const model of ["gpt-image-2", "gpt-image-1"]) {
    upstream.setRoute(`/v1/images/tasks/task-${model}`, {
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "SUCCESS" }),
    });
    upstream.setRoute(`/v1/images/tasks/task-${model}/content`, {
      status: 200,
      headers: { "content-type": "image/png" },
      body: model === "gpt-image-2" ? pngA : pngB,
    });
  }
  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` } });
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(page.getByRole("button", { name: "已开启" })).toBeVisible();
  await pickOption(page, "B 模型", "gpt-image-1");
  await generateAndWait(page, "对比两只猫", 2);
  await expect(page.getByText("模型对比 · gpt-image-2 vs gpt-image-1")).toBeVisible();
  await expect(page.locator("[data-result-id]")).toHaveCount(2);
});

test("banana SVG layering returns PNG + SVG group, badges and layer panel controls", async ({ page }) => {
  const png = pngBytes(64, 64);
  const svg = svgText();
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", (req, res) => {
    const body = JSON.parse(new TextDecoder().decode(req.body)) as {
      generationConfig?: { imageConfig?: { task?: string; imageSize?: string; background?: string } };
    };
    const imageConfig = body.generationConfig?.imageConfig ?? {};
    const reply = bananaResponse(
      imageConfig.task === "SVG_LAYERING"
        ? [
            { mimeType: "image/png", data: png.toString("base64") },
            { mimeType: "image/svg+xml", data: Buffer.from(svg, "utf8").toString("base64") },
          ]
        : [{ mimeType: "image/png", data: png.toString("base64") }]
    );
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  });
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  const svgSwitch = page.getByRole("switch", { name: /SVG 图层/ });
  await svgSwitch.click();
  await expect(svgSwitch).toHaveAttribute("aria-checked", "true");
  await generateAndWait(page, "一枚矢量徽章", 2);
  const svgRequest = upstream.requests.find((r) => r.url.includes("gemini-nano-banana-3:generateContent"));
  expect(svgRequest).toBeTruthy();
  const svgBody = JSON.parse(new TextDecoder().decode(svgRequest!.body)) as {
    generationConfig?: { imageConfig?: { task?: string; imageSize?: string; background?: string } };
  };
  expect(svgBody.generationConfig?.imageConfig?.task).toBe("SVG_LAYERING");
  expect(svgBody.generationConfig?.imageConfig?.imageSize).toBe("1K");
  expect(svgBody.generationConfig?.imageConfig?.background).toBeUndefined();
  await expect(page.getByText("SVG 图层 · 矢量 + 预览")).toBeVisible();
  await expect(page.locator("[data-result-id]").getByText("SVG", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /查看图片 2：/ }).click();
  const viewer = page.getByRole("dialog");
  await expect(viewer).toBeVisible();
  await viewer.getByRole("button", { name: "SVG 图层", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "SVG 图层" });
  await expect(panel).toBeVisible();
  const layerBox = panel.getByRole("checkbox", { name: /显示图层 / });
  await expect(layerBox).toHaveCount(2);
  await layerBox.first().click();
  await expect(layerBox.first()).not.toBeChecked();
  await panel.getByRole("button", { name: "全部显示" }).click();
  await expect(layerBox.first()).toBeChecked();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    panel.getByRole("button", { name: /下载图层 / }).first().click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.svg$/);
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
});

test("banana transparent background result shows the alpha badge", async ({ page }) => {
  const rgba = pngRgbaBytes(64, 64);
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", bananaResponse([
    { mimeType: "image/png", data: rgba.toString("base64") },
  ]));
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  const transparentSwitch = page.getByRole("switch", { name: /透明背景/ });
  await transparentSwitch.click();
  await generateAndWait(page, "透明贴纸", 1);
  await expect(page.locator("[data-result-id]").first().getByText("透明", { exact: true })).toBeVisible();
  const request = upstream.requests.find((r) => r.url.includes("gemini-nano-banana-3:generateContent"));
  expect(request).toBeTruthy();
  const body = JSON.parse(new TextDecoder().decode(request!.body)) as { generationConfig: { imageConfig: { background?: string } } };
  expect(body.generationConfig.imageConfig.background).toBe("TRANSPARENT");
});

test("banana generation-time layers use the selected 3 count and group the returned parts", async ({ page }) => {
  const png = pngBytes(64, 64);
  let calls = 0;
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", (req, res) => {
    calls += 1;
    const reply = bananaResponse(Array.from({ length: calls === 1 ? 1 : 3 }, () => ({
      mimeType: "image/png", data: png.toString("base64"),
    })));
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  });
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  const layerSwitch = page.getByRole("switch", { name: /生成时分层/ });
  await layerSwitch.click();
  await expect(layerSwitch).toHaveAttribute("aria-checked", "true");
  const countSelect = page.getByLabel("分层数量");
  await expect(countSelect).toBeEnabled();
  await countSelect.selectOption("3");
  await page.getByLabel("提示词").fill("一只戴帽子的猫");
  await page.getByRole("button", { name: "生成", exact: true }).click();
  await expect(page.getByText("分层 · 3 张")).toBeVisible({ timeout: 30_000 });
  const group = page.getByText("分层 · 3 张").locator("..").locator("..");
  await expect(page.locator("[data-result-id]")).toHaveCount(2);
  await expect(group.locator("[data-result-id]")).toHaveCount(1);
  const firstLayer = group.locator("[data-result-id]").first();
  await expect(group.getByRole("button", { name: /下载本组：/ })).toHaveCount(0);
  await expect(firstLayer.getByRole("button", { name: "展开 3" })).toBeVisible();
  const downloads: Download[] = [];
  page.on("download", (download) => downloads.push(download));
  await firstLayer.getByRole("button", { name: "图片操作" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  for (const name of [/局部重绘/, /指定色值换色/, /对这张图分层/, /^4K 重绘/]) {
    await expect(dialog.getByRole("button", { name })).toHaveCount(0);
  }
  await expect(dialog.getByRole("button", { name: "下载", exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "下载本组" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => downloads.length).toBe(1);
  expect(downloads[0].suggestedFilename()).toMatch(/^ai-images-3-\d{8}-\d{6}\.zip$/);
  const groupEntries = unzipSync(new Uint8Array(await readFile(await downloads[0].path())));
  expect(Object.keys(groupEntries)).toHaveLength(3);
  expect(Object.keys(groupEntries).every((name) => name.endsWith(".png"))).toBe(true);
  await expect(page.getByText("已打包下载 3 张")).toBeVisible();
  await firstLayer.getByRole("button", { name: "展开 3" }).click();
  await expect(firstLayer.getByRole("button", { name: "收起" })).toHaveAttribute("aria-expanded", "true");
  await expect(group.locator("[data-result-id]")).toHaveCount(3);
  await expect(page.locator("[data-result-id]")).toHaveCount(4);
  await firstLayer.getByRole("button", { name: "图片操作" }).click();
  await expect(dialog).toBeVisible();
  for (const name of [/局部重绘/, /指定色值换色/, /对这张图分层/, /^4K 重绘/]) {
    await expect(dialog.getByRole("button", { name })).toBeVisible();
  }
  await expect(dialog.getByRole("button", { name: "下载本组" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "下载", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => downloads.length).toBe(2);
  expect(downloads[1].suggestedFilename()).toMatch(/\.png$/);
  await page.getByRole("button", { name: "全部下载" }).click();
  await expect.poll(() => downloads.length).toBe(3);
  expect(downloads[2].suggestedFilename()).toMatch(/^ai-images-4-\d{8}-\d{6}\.zip$/);
  const allEntries = unzipSync(new Uint8Array(await readFile(await downloads[2].path())));
  expect(Object.keys(allEntries)).toHaveLength(4);
  await expect(page.getByText("已打包下载 4 张")).toBeVisible();
  await firstLayer.getByRole("button", { name: "收起" }).click();
  await expect(page.locator("[data-result-id]")).toHaveCount(2);
  const layerRequests = () => upstream.requests.filter((r) => r.url.includes("gemini-nano-banana-3:generateContent"));
  await expect.poll(() => layerRequests().length).toBe(2);
  const bodies = layerRequests().map((r) => JSON.parse(new TextDecoder().decode(r.body)) as {
    contents?: Array<{ parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> }>;
    generationConfig?: { imageConfig?: { background?: string } };
  });
  expect(JSON.stringify(bodies[0])).not.toContain("Decompose this photograph");
  expect(JSON.stringify(bodies[1])).toContain("exactly 3 full-frame layers");
  expect(JSON.stringify(bodies[1])).toContain("Output 3 images");
  expect(JSON.stringify(bodies[1])).not.toContain("exactly 5");
  const parts = (bodies[1].contents ?? []).flatMap((content) => content.parts ?? []);
  const inline = parts.filter((part) => part.inlineData);
  expect(inline).toHaveLength(1);
  expect(inline[0].inlineData?.data).toBe(png.toString("base64"));
  expect(bodies[1].generationConfig?.imageConfig?.background).toBe("TRANSPARENT");
  await page.waitForTimeout(500);
  expect(layerRequests()).toHaveLength(2);
});

test("banana options hide 张数 and the optional main color can stay empty or be cleared", async ({ page }) => {
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  await expect(page.getByText("张数", { exact: true })).toHaveCount(0);
  const brandColor = page.getByRole("textbox", { name: "主色", exact: true });
  await expect(brandColor).toHaveValue("");
  await expect(brandColor).toHaveAttribute("placeholder", "留空则不指定");
  await brandColor.fill("#112233");
  await expect(page.getByRole("button", { name: "清除主色" })).toBeVisible();
  await page.getByRole("button", { name: "清除主色" }).click();
  await expect(brandColor).toHaveValue("");
  await expect(page.getByRole("button", { name: "清除主色" })).toHaveCount(0);
});

test("recolor dialog zooms only its fixed canvas viewport and exposes a color picker", async ({ page }) => {
  const png = pngBytes(512, 512);
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", bananaResponse([
    { mimeType: "image/png", data: png.toString("base64") },
  ]));
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  await generateAndWait(page, "换色缩放测试", 1);
  await page.getByRole("button", { name: "图片操作" }).click();
  await page.getByRole("button", { name: /指定色值换色/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const viewport = page.locator("[data-mask-viewport]");
  const stage = page.locator("[data-mask-stage]");
  await expect.poll(() => viewport.locator("img").evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(512);
  const beforeViewport = await viewport.boundingBox();
  const beforeStage = await stage.boundingBox();
  if (!beforeViewport || !beforeStage) throw new Error("遮罩画布未完成布局");
  const zoomIn = page.getByRole("button", { name: "放大蒙版视图" });
  await zoomIn.click();
  await expect(page.getByLabel("缩放比例")).toHaveText("125%");
  await zoomIn.click();
  await expect(page.getByLabel("缩放比例")).toHaveText("150%");
  const zoomedViewport = await viewport.boundingBox();
  const zoomedStage = await stage.boundingBox();
  if (!zoomedViewport || !zoomedStage) throw new Error("放大后的遮罩画布缺少布局");
  expect(Math.round(zoomedViewport.width)).toBe(Math.round(beforeViewport.width));
  expect(Math.round(zoomedViewport.height)).toBe(Math.round(beforeViewport.height));
  expect(zoomedStage.width).toBeGreaterThan(beforeStage.width * 1.4);
  const overflow = await viewport.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight }));
  expect(overflow.sw).toBeGreaterThan(overflow.cw);
  expect(overflow.sh).toBeGreaterThan(overflow.ch);
  await page.getByRole("button", { name: "适应窗口" }).click();
  await page.getByRole("button", { name: "缩小蒙版视图" }).click();
  await expect(page.getByLabel("缩放比例")).toHaveText("75%");
  const shrunkStage = await stage.boundingBox();
  const shrunkViewport = await viewport.boundingBox();
  expect(shrunkStage!.width).toBeLessThan(beforeStage.width * 0.8);
  expect(Math.round(shrunkViewport!.height)).toBe(Math.round(beforeViewport.height));
  const picker = page.getByLabel("目标色取色器");
  expect(await picker.getAttribute("type")).toBe("color");
  await picker.evaluate((el) => {
    const input = el as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "#123456");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(page.getByLabel("十六进制色值")).toHaveValue("#123456");
});

test("uploaded reference can be layered with the chosen count and stays in the reference strip", async ({ page }) => {
  const png = pngBytes(64, 64);
  const uploadPng = pngBytes(2480, 3508);
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", bananaResponse([
    { mimeType: "image/png", data: png.toString("base64") },
    { mimeType: "image/png", data: png.toString("base64") },
    { mimeType: "image/png", data: png.toString("base64") },
  ]));
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  await expect(page.getByRole("combobox", { name: "参考图清晰度" })).toContainText("原图直传");
  await expect(page.getByText(/小提示：香蕉模式默认「原图直传」/)).toBeVisible();
  const generateButton = page.getByRole("button", { name: "生成", exact: true });
  const column = page.locator('[data-slot="generate-column"]');
  const repaintButton = column.getByRole("button", { name: "局部重绘参考图" });
  const layerButton = column.getByRole("button", { name: "参考图分层" });
  await expect(repaintButton).toBeVisible();
  await expect(layerButton).toBeVisible();
  await expect(repaintButton).toBeDisabled();
  await expect(layerButton).toBeDisabled();
  await expect(column.getByText("重绘 / 分层一次只支持 1 张参考图，请先上传 1 张参考图。")).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles([
    { name: "原图.png", mimeType: "image/png", buffer: uploadPng },
    { name: "多余.png", mimeType: "image/png", buffer: pngBytes(64, 64, [10, 10, 10]) },
  ]);
  await expect(page.getByText("2 / 8 张参考")).toBeVisible();
  await expect(repaintButton).toBeDisabled();
  await expect(layerButton).toBeDisabled();
  await expect(column.getByText("重绘 / 分层一次只支持 1 张参考图（当前 2 张），请先删除多余参考图。")).toBeVisible();
  await page.getByRole("button", { name: "删除 多余.png" }).click();
  await expect(page.getByText("1 / 8 张参考")).toBeVisible();
  await expect(column.getByText("重绘 / 分层一次只支持 1 张参考图（当前 2 张），请先删除多余参考图。")).toHaveCount(0);
  await expect(repaintButton).toBeEnabled();
  await expect(layerButton).toBeEnabled();
  const layerBox = await layerButton.boundingBox();
  const generateBox = await generateButton.boundingBox();
  expect(layerBox!.y).toBeLessThan(generateBox!.y);
  expect(Math.abs(layerBox!.x - generateBox!.x)).toBeLessThan(60);
  await layerButton.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("确认对参考图分层？")).toBeVisible();
  await expect(dialog.getByText(/参考图实际尺寸 2480×3508，推荐 4K 档。分层清晰度最高可选推荐档，不能选更高档，可手动降档。/)).toBeVisible();
  await expect(dialog.getByLabel("分层清晰度")).toHaveValue("4k");
  await expect(dialog.getByText(/预计耗时：约 6–10 分钟（5 层 4K；仅 3 层 1K 实测约 105 秒，其他组合未实测/)).toBeVisible();
  await dialog.getByLabel("分层清晰度").selectOption("2k");
  await expect(dialog.getByText(/预计耗时：约 4–6 分钟（5 层 2K；/)).toBeVisible();
  await expect(dialog.getByText(/会把这张参考图交给香蕉模型（测试节点 · gemini-nano-banana-3）拆成同画幅的独立图层，原图仍留在参考图条。会再次调用模型并产生额外费用，以你的渠道实际计费为准。 参考图实际尺寸 2480×3508，推荐 4K 档。/)).toBeVisible();
  await expect(dialog.getByText("确认后会调用香蕉模型（测试节点 · gemini-nano-banana-3），额外计费")).toBeVisible();
  await expect(dialog.getByLabel("分层数量")).toHaveValue("5");
  await dialog.getByLabel("分层数量").selectOption("3");
  await expect(dialog.getByText(/预计耗时：约 3–4 分钟（3 层 2K；/)).toBeVisible();
  await dialog.getByLabel("分层清晰度").selectOption("1k");
  await expect(dialog.getByText("预计耗时：约 2 分钟（3 层 1K 实测约 105 秒，以上游实际为准）。")).toBeVisible();
  await dialog.getByLabel("分层数量").selectOption("4");
  await expect(dialog.getByText(/预计耗时：约 2–3 分钟（4 层 1K；/)).toBeVisible();
  await dialog.getByLabel("分层数量").selectOption("3");
  await dialog.getByLabel("分层清晰度").selectOption("2k");
  await dialog.getByRole("button", { name: "确认分层" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("分层 · 3 张")).toBeVisible({ timeout: 30_000 });
  const group = page.getByText("分层 · 3 张").locator("..").locator("..");
  await page.getByRole("button", { name: "展开 3" }).click();
  await expect(group.locator("[data-result-id]")).toHaveCount(3);
  await expect(page.getByText("1 / 8 张参考")).toBeVisible();
  const requests = upstream.requests.filter((request) => request.url.includes("gemini-nano-banana-3:generateContent"));
  expect(requests).toHaveLength(1);
  const body = JSON.parse(new TextDecoder().decode(requests[0].body)) as {
    contents?: Array<{ parts?: Array<{ inlineData?: { data?: string } }> }>;
    generationConfig?: { imageConfig?: { background?: string; imageSize?: string } };
  };
  expect(JSON.stringify(body)).toContain("exactly 3 full-frame layers");
  expect(JSON.stringify(body)).toContain("Output 3 images");
  const inline = (body.contents ?? []).flatMap((content) => content.parts ?? []).filter((part) => part.inlineData);
  expect(inline).toHaveLength(1);
  expect(inline[0].inlineData?.data).toBe(uploadPng.toString("base64"));
  expect(body.generationConfig?.imageConfig?.background).toBe("TRANSPARENT");
  expect(body.generationConfig?.imageConfig?.imageSize).toBe("2K");
});

test("uploaded reference layer quality is capped at its recommended tier", async ({ page }) => {
  const png = pngBytes(64, 64);
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", bananaResponse([
    { mimeType: "image/png", data: png.toString("base64") },
    { mimeType: "image/png", data: png.toString("base64") },
    { mimeType: "image/png", data: png.toString("base64") },
  ]));
  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` }, settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" } });
  await page.locator('input[type="file"]').setInputFiles({ name: "1K小图.png", mimeType: "image/png", buffer: pngBytes(1024, 1024) });
  await expect(page.getByText("1 / 8 张参考")).toBeVisible();
  await page.getByRole("button", { name: "参考图分层" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/参考图实际尺寸 1024×1024，推荐 1K 档。分层清晰度最高可选推荐档，不能选更高档，可手动降档。/)).toBeVisible();
  await expect(dialog.getByLabel("分层清晰度")).toHaveValue("1k");
  await expect(dialog.getByRole("option", { name: "4K", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("option", { name: "2K", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("option", { name: "1K", exact: true })).toBeEnabled();
  await dialog.getByLabel("分层数量").selectOption("3");
  await dialog.getByRole("button", { name: "确认分层" }).click();
  await expect(page.getByText("分层 · 3 张")).toBeVisible({ timeout: 30_000 });
  const requests = upstream.requests.filter((request) => request.url.includes("gemini-nano-banana-3:generateContent"));
  expect(requests).toHaveLength(1);
  const body = JSON.parse(new TextDecoder().decode(requests[0].body)) as { generationConfig?: { imageConfig?: { imageSize?: string } } };
  expect(body.generationConfig?.imageConfig?.imageSize).toBe("1K");
});

test("banana generation-time layers default to 5", async ({ page }) => {
  const png = pngBytes(64, 64);
  let calls = 0;
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", (req, res) => {
    calls += 1;
    const reply = bananaResponse(Array.from({ length: calls === 1 ? 1 : 5 }, () => ({
      mimeType: "image/png", data: png.toString("base64"),
    })));
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  });
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  await page.getByRole("switch", { name: /生成时分层/ }).click();
  const countSelect = page.getByLabel("分层数量");
  await expect(countSelect).toHaveValue("5");
  await page.getByLabel("提示词").fill("默认五层");
  await page.getByRole("button", { name: "生成", exact: true }).click();
  await expect(page.getByText("分层 · 5 张")).toBeVisible({ timeout: 30_000 });
  const group = page.getByText("分层 · 5 张").locator("..").locator("..");
  await expect(page.locator("[data-result-id]")).toHaveCount(2);
  await page.getByRole("button", { name: "展开 5" }).click();
  await expect(group.locator("[data-result-id]")).toHaveCount(5);
  await expect(page.locator("[data-result-id]")).toHaveCount(6);
  const bodies = upstream.requests
    .filter((r) => r.url.includes("gemini-nano-banana-3:generateContent"))
    .map((r) => JSON.parse(new TextDecoder().decode(r.body)));
  expect(bodies).toHaveLength(2);
  expect(JSON.stringify(bodies[1])).toContain("exactly 5 full-frame layers");
  expect(JSON.stringify(bodies[1])).toContain("Output 5 images");
});

test("banana 4K upscale sends fixed prompt and records a banana history entry", async ({ page }) => {
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", bananaResponse([
    { mimeType: "image/png", data: pngBytes(64, 64).toString("base64") },
  ]));
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  await generateAndWait(page, "一杯咖啡", 1);
  const card = page.locator("[data-result-id]").first();
  const requestCount = () => upstream.requests.filter((r) => r.url.includes("gemini-nano-banana-3:generateContent")).length;
  await card.getByRole("button", { name: "图片操作" }).click();
  await expect(page.getByRole("note")).toHaveText("🍌 以下图片编辑会调用所选香蕉模型并产生额外费用，以你的渠道实际计费为准；下载和移除图片不收费。");
  await expect(page.getByText("重新生成 · 调用香蕉模型，额外计费")).toBeVisible();
  await page.getByRole("button", { name: /^4K 重绘/ }).click();
  await expect(page.getByRole("button", { name: "确认 4K 重绘" })).toBeVisible();
  await expect(page.getByText("会再次调用香蕉模型（测试节点 · gemini-nano-banana-3）并产生额外费用，以你的渠道实际计费为准。4K 重绘会重新生成一张图，无法撤销。")).toBeVisible();
  await expect(page.getByText(/6 积分/)).toHaveCount(0);
  expect(requestCount()).toBe(1);
  await page.getByRole("button", { name: "取消" }).click();
  expect(requestCount()).toBe(1);
  await expect(page.locator("[data-result-id]")).toHaveCount(1);
  await page.getByRole("button", { name: /^4K 重绘/ }).click();
  await page.getByRole("button", { name: "确认 4K 重绘" }).click();
  await expect(page.locator("[data-result-id]")).toHaveCount(2, { timeout: 20_000 });
  expect(requestCount()).toBe(2);
  const requests = upstream.requests.filter((r) => r.url.includes("gemini-nano-banana-3:generateContent"));
  const body = new TextDecoder().decode(requests[1].body);
  expect(body).toContain("将这张图重绘为 4K 超高清版本：构图、内容、颜色与风格必须与原图完全一致，只提升分辨率与细节清晰度。");
  expect(body).toContain('"imageSize":"4K"');
  expect(body).toContain('"responseModalities":["IMAGE"]');
  await expect.poll(async () => {
    const records = (await readIndexedDb(page, "image-gen-db-v5", "history")) as Array<{ params?: { mode?: string } }>;
    return records.length;
  }).toBe(2);
  const records = (await readIndexedDb(page, "image-gen-db-v5", "history")) as Array<{ params?: { mode?: string; quality?: string } }>;
  expect(records.every((record) => record.params?.mode === "banana")).toBe(true);
  expect(records.some((record) => record.params?.quality === "4k")).toBe(true);
});


test("gpt-image result opens banana edits and 4K uses the explicitly selected banana node", async ({ page }) => {
  const png = pngBytes(64, 64);
  upstream.setRoute("/v1/images/generations/async", { status: 404, body: "not found" });
  upstream.setRoute("/v1/images/generations", {
    status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }),
  });
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", bananaResponse([{ mimeType: "image/png", data: png.toString("base64") }]));
  await seedApp(page, {
    profiles: [
      { id: "gpt-node", name: "GPT 节点", baseUrl: `${upstream.baseUrl}/v1`, apiKey: "sk-gpt", proxyUrl: "" },
      { id: "banana-node", name: "香蕉节点", baseUrl: `${upstream.baseUrl}/v1`, apiKey: "sk-banana", proxyUrl: "" },
    ],
    activeId: "gpt-node",
    settings: { defaultModel: "gpt-image-2" },
  });
  await generateAndWait(page, "GPT 原图", 1);
  const card = page.locator("[data-result-id]").first();
  await expect(card).toContainText("gpt-image-2");
  await card.getByRole("button", { name: "图片操作" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("note")).toHaveText("🍌 以下图片编辑会调用所选香蕉模型并产生额外费用，以你的渠道实际计费为准；下载和移除图片不收费。");
  for (const name of [/局部重绘…/, /指定色值换色…/, /对这张图分层…/, /^4K 重绘/]) {
    await expect(dialog.getByRole("button", { name })).toBeVisible();
  }
  const picker = dialog.getByRole("combobox", { name: "用于编辑的香蕉模型" });
  expect(await picker.locator("option").allTextContents()).toEqual([
    "GPT 节点 · gemini-nano-banana-3", "香蕉节点 · gemini-nano-banana-3",
  ]);
  await picker.selectOption({ label: "香蕉节点 · gemini-nano-banana-3" });
  await dialog.getByRole("button", { name: /^4K 重绘/ }).click();
  await expect(dialog.getByText("会再次调用香蕉模型（香蕉节点 · gemini-nano-banana-3）并产生额外费用，以你的渠道实际计费为准。4K 重绘会重新生成一张图，无法撤销。")).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "用于编辑的香蕉模型" }).locator("option:checked")).toHaveText("香蕉节点 · gemini-nano-banana-3");
  await dialog.getByRole("button", { name: "确认 4K 重绘" }).click();
  await expect(page.locator("[data-result-id]")).toHaveCount(2, { timeout: 20_000 });
  await expect(page.locator("[data-result-id]").filter({ hasText: "香蕉节点 · gemini-nano-banana-3" })).toHaveCount(1);
  const bananaRequests = upstream.requests.filter((request) => request.url.includes("gemini-nano-banana-3:generateContent"));
  expect(bananaRequests).toHaveLength(1);
  expect(bananaRequests[0].headers.authorization).toBe("Bearer sk-banana");
  expect(bananaRequests[0].headers["x-goog-api-key"]).toBe("sk-banana");
  expect(new TextDecoder().decode(bananaRequests[0].body)).toContain("将这张图重绘为 4K 超高清版本");
});

test("smart point selection stays lazy, then an auto mask can recolor the clicked banana result", async ({ page }) => {
  test.setTimeout(120_000);
  const png = pngBytes(512, 512);
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", bananaResponse([{ mimeType: "image/png", data: png.toString("base64") }]));
  const smartAssetRequests: string[] = [];
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/smart-select/") || pathname.startsWith("/models/")) smartAssetRequests.push(pathname);
  });
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  await generateAndWait(page, "智能点选换色原图", 1);
  await page.locator("[data-result-id]").first().getByRole("button", { name: "图片操作" }).click();
  await page.getByRole("button", { name: /指定色值换色…/ }).click();
  const dialog = page.getByRole("dialog", { name: "指定色值换色" });
  await expect(dialog).toBeVisible();
  expect(smartAssetRequests).toEqual([]);
  await dialog.getByRole("button", { name: "智能点选" }).click();
  await expect(dialog.getByText(/正在下载本地选区模型|点击图中的物体/)).toBeVisible();
  await expect(dialog.getByText(/点击图中的物体/)).toBeVisible({ timeout: 60_000 });
  expect(smartAssetRequests.some((pathname) => pathname === "/smart-select/worker.js")).toBe(true);
  expect(smartAssetRequests.some((pathname) => pathname.endsWith("/vision_encoder_quantized.onnx"))).toBe(true);
  const canvas = dialog.getByLabel("蒙版绘制区");
  await canvas.click({ position: { x: 256, y: 256 } });
  await expect(dialog.getByText("1 个智能选区")).toBeVisible({ timeout: 60_000 });
  await expect(dialog.locator("[data-smart-point]")).toHaveCount(1);
  await dialog.getByLabel("十六进制色值").fill("#00FF00");
  await dialog.getByRole("button", { name: "开始换色" }).click();
  await expect(page.locator("[data-result-id]")).toHaveCount(2, { timeout: 30_000 });
  const requests = upstream.requests.filter((request) => request.url.includes("gemini-nano-banana-3:generateContent"));
  expect(requests).toHaveLength(2);
  const body = JSON.parse(new TextDecoder().decode(requests[1].body)) as {
    contents: Array<{ parts: Array<{ text?: string; imageMetadata?: { referenceType?: string } }> }>;
  };
  const parts = body.contents.flatMap((content) => content.parts);
  expect(parts.some((part) => part.imageMetadata?.referenceType === "MASK")).toBe(true);
  expect(parts.map((part) => part.text ?? "").join("\n")).toContain("#00FF00");
});

test("查看日志 menu row is gated by the result node accessToken", async ({ page }) => {
  const png = pngBytes(64, 64);
  upstream.setRoute("/v1/images/generations/async", { status: 404, body: "not found" });
  upstream.setRoute("/v1/images/generations", {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }),
  });
  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` } });
  await generateAndWait(page, "没有访问令牌的结果", 1);
  const card = page.locator("[data-result-id]").first();
  await card.getByRole("button", { name: "图片操作" }).click();
  await expect(page.getByRole("dialog", { name: "图片操作" })).toBeVisible();
  await expect(page.getByRole("button", { name: "查看日志" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.evaluate(() => {
    const key = "image-gen-api-profiles";
    const profiles = JSON.parse(localStorage.getItem(key) ?? "[]") as Array<Record<string, unknown>>;
    profiles[0].accessToken = "relay-token-123";
    localStorage.setItem(key, JSON.stringify(profiles));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });
  await card.getByRole("button", { name: "图片操作" }).click();
  await expect(page.getByRole("button", { name: "查看日志" })).toBeVisible();
});

test("banana region repaint sends MASK inlineData and cancelling a stroke disables submit", async ({ page }) => {
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", bananaResponse([
    { mimeType: "image/png", data: pngBytes(64, 64).toString("base64") },
  ]));
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  await generateAndWait(page, "桌上的杯子", 1);
  const card = page.locator("[data-result-id]").first();
  await card.getByRole("button", { name: "图片操作" }).click();
  await page.getByRole("button", { name: /局部重绘…/ }).click();
  const dialog = page.getByRole("dialog", { name: "局部重绘" });
  await expect(dialog).toBeVisible();
  const canvas = dialog.locator("canvas");
  const box = await canvas.boundingBox();
  expect(box).toBeTruthy();
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  await page.mouse.move(cx - 30, cy - 10);
  await page.mouse.down();
  await page.mouse.move(cx + 30, cy + 10, { steps: 4 });
  await page.mouse.up();
  await expect(dialog.getByRole("button", { name: "开始重绘" })).toBeDisabled();
  await dialog.getByLabel("这块要改成什么").fill("把杯身换成玻璃材质，保持桌面光影不变");
  await expect(dialog.getByRole("button", { name: "开始重绘" })).toBeEnabled();
  await dialog.getByRole("button", { name: "开始重绘" }).click();
  await expect(page.locator("[data-result-id]")).toHaveCount(2, { timeout: 20_000 });
  await expect(dialog).toHaveCount(0);
  const requests = upstream.requests.filter((r) => r.url.includes("gemini-nano-banana-3:generateContent"));
  expect(requests.length).toBe(2);
  const body = JSON.parse(new TextDecoder().decode(requests[1].body)) as {
    contents: Array<{ parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string }; imageMetadata?: { referenceType?: string } }> }>;
  };
  const parts = body.contents.flatMap((content) => content.parts);
  const maskPart = parts.find((part) => part.imageMetadata?.referenceType === "MASK");
  expect(maskPart).toBeTruthy();
  expect(maskPart!.inlineData?.mimeType).toBe("image/png");
  expect(maskPart!.inlineData?.data.length).toBeGreaterThan(10);
  const texts = parts.map((part) => part.text ?? "").join("\n");
  expect(texts).toContain("只修改蒙版白色区域覆盖的部分；蒙版黑色区域必须与原图完全一致。");
  expect(texts).toContain("把杯身换成玻璃材质，保持桌面光影不变");

  await page.locator("[data-result-id]").first().hover();
  await page.locator("[data-result-id]").first().getByRole("button", { name: "图片操作" }).click();
  await page.getByRole("button", { name: /局部重绘…/ }).click();
  const dialog2 = page.getByRole("dialog", { name: "局部重绘" });
  const canvas2 = dialog2.locator("canvas");
  await dialog2.getByLabel("这块要改成什么").fill("把背景换成浅蓝色");
  await expect(dialog2.getByRole("button", { name: "开始重绘" })).toBeDisabled();
  const box2 = await canvas2.boundingBox();
  await page.mouse.move(box2!.x + 40, box2!.y + 40);
  await page.mouse.down();
  await page.mouse.move(box2!.x + 80, box2!.y + 60, { steps: 2 });
  await expect(dialog2.getByRole("button", { name: "开始重绘" })).toBeEnabled();
  await canvas2.dispatchEvent("pointercancel", { pointerId: 1 });
  await page.mouse.up();
  await expect(dialog2.getByRole("button", { name: "开始重绘" })).toBeDisabled();
  await dialog2.getByRole("button", { name: "取消" }).click();
});

test("banana probe page runs one request per double click and copies the report", async ({ page }) => {
  const requests: Array<{ step: string; model: string }> = [];
  let copied = "";
  await page.addInitScript(() => {
    localStorage.setItem("image-gen-api-profiles", JSON.stringify([{ id: "p1", name: "测试节点", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-e2e", proxyUrl: "" }]));
    localStorage.setItem("image-gen-api-active", "p1");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => { (window as unknown as { __copied: string }).__copied = text; } },
    });
  });
  await page.route("**/api/banana/probe", async (route) => {
    const body = route.request().postDataJSON() as { step: string; model: string };
    requests.push(body);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, status: 200, ms: 500, detail: "ok" }),
    });
  });
  await page.goto("/banana-probe");
  await expect(page.getByRole("heading", { name: "香蕉能力探测" })).toBeVisible({ timeout: 20_000 });
  const step2 = page.getByRole("button", { name: /② 基础生图/ });
  await step2.click();
  await step2.dispatchEvent("click");
  await expect.poll(() => requests.length).toBe(1);
  await expect(step2).toBeEnabled({ timeout: 10_000 });
  expect(requests[0].step).toBe("image");
  expect(requests[0].model).toBe("gemini-nano-banana-3");
  const rest: Array<[RegExp, string]> = [
    [/① 列模型/, "models"],
    [/③ 透明背景/, "transparent"],
    [/④ Chat 通道/, "chat"],
    [/⑤ Gemini 原生/, "gemini"],
  ];
  let expected = 1;
  for (const [name, step] of rest) {
    const button = page.getByRole("button", { name });
    await button.click();
    expected += 1;
    await expect.poll(() => requests.length).toBe(expected);
    await expect(button).toBeEnabled({ timeout: 10_000 });
    expect(requests.at(-1)?.step).toBe(step);
  }
  expect(requests.map((r) => r.step)).toEqual(["image", "models", "transparent", "chat", "gemini"]);
  await expect(page.getByRole("heading", { level: 2 })).toHaveCount(5);
  await page.getByRole("button", { name: "复制报告" }).click();
  await expect(page.getByRole("button", { name: "复制报告" })).toHaveAttribute("data-copied", "true");
  await expect(page.getByText("已复制")).toBeAttached();
  copied = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? "");
  for (const step of ["image", "models", "transparent", "chat", "gemini"]) expect(copied).toContain(`"${step}"`);
  expect(copied).toContain("\"model\": \"gemini-nano-banana-3\"");
});
