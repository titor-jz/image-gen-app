import { test, expect } from "@playwright/test";
import { createMockUpstream, type MockUpstream } from "../helpers/mockUpstream";
import { gifBytes, generateAndWait, imageDataUrl, openHistory, pngBytes, readIndexedDb, seedApp } from "./helpers";

let upstream: MockUpstream;

const MODELS = { data: [{ id: "gpt-image-2" }, { id: "gpt-image-2.6-flare" }, { id: "gemini-nano-banana-3" }, { id: "gpt-image-1" }] };

test.beforeEach(async () => {
  upstream = await createMockUpstream();
  upstream.setRoute("/v1/models", { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(MODELS) });
});

test.afterEach(async () => {
  await upstream.close();
});

test("async generation completes, persists to history and restores params after reload", async ({ page }) => {
  const png = pngBytes(64, 64);
  upstream.setRoute("/v1/images/generations/async", {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ task_id: "task-async-1" }),
  });
  let polls = 0;
  upstream.setRoute("/v1/images/tasks/task-async-1", (_req, res) => {
    polls += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(polls === 1 ? { status: "IN_PROGRESS" } : { status: "SUCCESS" }));
  });
  upstream.setRoute("/v1/images/tasks/task-async-1/content", {
    status: 200,
    headers: { "content-type": "image/png" },
    body: png,
  });

  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` } });
  const prompt = "中式山水，云雾缭绕的清晨";
  await page.getByLabel("提示词").fill(prompt);
  await page.getByRole("button", { name: "生成", exact: true }).click();
  const activeTask = page.locator("[data-task-id]").first();
  await expect(activeTask).toBeVisible();
  await expect(activeTask.getByRole("progressbar")).toBeVisible();
  await expect(page.locator("[data-result-id]")).toHaveCount(1, { timeout: 30_000 });

  await expect(page.locator('[role="alert"]:has-text("提示：")')).toHaveCount(0);
  await expect(page.locator("[data-result-id]").first()).toBeVisible();
  expect(polls).toBeGreaterThanOrEqual(2);

  const submit = upstream.requests.find((request) => request.url.startsWith("/v1/images/generations/async"));
  expect(submit).toBeTruthy();
  const submitText = new TextDecoder().decode(submit!.body);
  expect(submitText).toContain(prompt);
  expect(submitText).toContain("response_format");
  const auth = submit!.headers.authorization;
  expect(auth).toBe("Bearer sk-e2e");

  await openHistory(page);
  await expect(page.getByRole("button", { name: `回填历史：${prompt.slice(0, 12)}` })).toBeVisible();

  await page.reload();
  await expect(page.getByRole("button", { name: "生成", exact: true })).toBeVisible();
  await expect(page.getByText("正在加载…")).toHaveCount(0);
  await openHistory(page);
  const row = page.getByRole("button", { name: `回填历史：${prompt.slice(0, 12)}` });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.getByLabel("提示词")).toHaveValue(prompt);
  await expect(page.locator("[data-result-id]")).toHaveCount(1);
  const current = page.getByLabel("当前参数");
  await expect(current).toContainText("模型 gpt-image-2");
  await expect(current).toContainText("自动");
  await expect(current).toContainText("1K");
  const restoredImage = page.locator("[data-result-id] img").first();
  await expect(restoredImage).toBeVisible();
  await expect.poll(() => restoredImage.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
});

test("falls back to sync generation over NDJSON when the async endpoint is missing", async ({ page }) => {
  const png = pngBytes(64, 64);
  upstream.setRoute("/v1/images/generations/async", { status: 404, body: "not found" });
  upstream.setRoute("/v1/images/generations", {
    status: 200,
    delayMs: 1200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }),
  });

  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` } });
  const prompt = "同步回落的一张静物画";
  await generateAndWait(page, prompt, 1);
  await expect(page.locator('[role="alert"]:has-text("提示：")')).toHaveCount(0);

  const sync = upstream.requests.find((request) => request.url.startsWith("/v1/images/generations") && !request.url.includes("/async") && request.method === "POST");
  expect(sync).toBeTruthy();
  const body = JSON.parse(new TextDecoder().decode(sync!.body)) as Record<string, unknown>;
  expect(body.prompt).toBe(prompt);
  expect(body.model).toBe("gpt-image-2");
  expect(body.quality).toBeDefined();

  await openHistory(page);
  await expect(page.getByRole("button", { name: `回填历史：${prompt.slice(0, 12)}` })).toBeVisible();
});

test("recovers an in-flight async task after reload and clears in_flight when done", async ({ page }) => {
  const png = pngBytes(64, 64);
  upstream.setRoute("/v1/images/generations/async", {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ task_id: "task-recover-1" }),
  });
  let done = false;
  upstream.setRoute("/v1/images/tasks/task-recover-1", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(done ? { status: "SUCCESS" } : { status: "IN_PROGRESS" }));
  });
  upstream.setRoute("/v1/images/tasks/task-recover-1/content", {
    status: 200,
    headers: { "content-type": "image/png" },
    body: png,
  });

  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` } });
  await page.getByLabel("提示词").fill("恢复测试的任务");
  await page.getByRole("button", { name: "生成", exact: true }).click();

  await expect
    .poll(() => upstream.requests.filter((request) => request.url.startsWith("/v1/images/tasks/task-recover-1")).length, { timeout: 20_000 })
    .toBeGreaterThanOrEqual(1);
  const submitsBefore = upstream.requests.filter((request) => request.url.startsWith("/v1/images/generations/async")).length;
  expect(submitsBefore).toBe(1);

  await page.reload();
  await expect(page.getByText(/已恢复 1 个生成中的任务/)).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("[data-task-id]")).toHaveCount(1);
  await expect(page.locator("[data-task-id]").getByRole("progressbar")).toBeVisible();
  await expect(page.locator("[data-result-id]")).toHaveCount(0);
  expect(upstream.requests.filter((request) => request.url.startsWith("/v1/images/generations/async")).length).toBe(1);

  done = true;
  await expect(page.locator("[data-result-id]")).toHaveCount(1, { timeout: 30_000 });
  expect(upstream.requests.filter((request) => request.url.startsWith("/v1/images/generations/async")).length).toBe(1);

  await expect.poll(async () => {
    const entries = (await readIndexedDb(page, "image-gen-db-v5", "in_flight")) as unknown[];
    return entries.length;
  }, { timeout: 15_000 }).toBe(0);

  await openHistory(page);
  await expect(page.getByText(/共 1 条/)).toBeVisible();
});

test("multiple references keep upload order, legend and GIF wrapper", async ({ page }) => {
  const gif = gifBytes();
  upstream.setRoute("/v1/images/generations/async", {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ task_id: "task-gif-1" }),
  });
  upstream.setRoute("/v1/images/tasks/task-gif-1", { status: 200, body: JSON.stringify({ status: "SUCCESS" }) });
  upstream.setRoute("/v1/images/tasks/task-gif-1/content", {
    status: 200,
    headers: { "content-type": "image/gif" },
    body: gif,
  });

  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gpt-image-2.6-flare", defaultOutputFormat: "gif" },
  });

  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles([
    { name: "first.png", mimeType: "image/png", buffer: pngBytes(48, 48, [255, 0, 0]) },
    { name: "second.png", mimeType: "image/png", buffer: pngBytes(48, 48, [0, 255, 0]) },
  ]);
  await expect(page.getByText("2 / 8 张参考")).toBeVisible();

  const prompt = "把图2改成蓝色背景";
  await generateAndWait(page, prompt, 1);
  await expect(page.locator("[data-result-id]").first()).toContainText("GIF");

  const submit = upstream.requests.find((request) => request.url.startsWith("/v1/images/generations/async"));
  expect(submit).toBeTruthy();
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(submit!.body);
  expect(raw).toContain("参考图按上传顺序编号：第1张=图1，第2张=图2");
  expect(raw).toContain("本次只需要修改图2（第2张）");
  expect(raw).toContain("生成无缝循环的GIF动图：把图2改成蓝色背景，画面包含持续的循环动态动作，帧与帧之间连续变化");
  expect(raw).toMatch(/name="size"[\s\S]*?1024x1024/);
  expect(raw).toMatch(/name="quality"[\s\S]*?(low|medium|high|auto)/);
  expect(raw).toContain('filename="image_1.png"');
  expect(raw).toContain('filename="image_2.png"');

  await openHistory(page);
  await expect(page.getByText(/共 1 条/)).toBeVisible();
});
