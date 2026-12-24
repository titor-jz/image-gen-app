import { test, expect } from "@playwright/test";
import { createMockUpstream, type MockUpstream } from "../helpers/mockUpstream";
import { generateAndWait, legacyHistoryCount, openHistory, pngBytes, readIndexedDb, seedApp, seedLegacyV4 } from "./helpers";

let upstream: MockUpstream;

const MODELS = { data: [{ id: "gpt-image-2" }, { id: "gpt-image-2.6-flare" }, { id: "gemini-nano-banana-3" }] };
const JSON_HEADERS = { "content-type": "application/json" };

test.beforeEach(async () => {
  upstream = await createMockUpstream();
  upstream.setRoute("/v1/models", { status: 200, headers: JSON_HEADERS, body: JSON.stringify(MODELS) });
});

test.afterEach(async () => {
  await upstream.close();
});

function jsonReply(body: unknown, status = 200) {
  return { status, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

test("relay balance and log dialog show matchedBy warning, approximate currency and restore focus", async ({ page }) => {
  upstream.setRoute("/api/user/self", jsonReply({ data: { quota: 6_170_000, used_quota: 500_000, request_count: 7, group: "default" } }));
  upstream.setRoute("/api/status", jsonReply({ message: "boom" }, 500));
  upstream.setRoute("/api/log/self", jsonReply({
    data: {
      items: [{
        id: 42,
        request_id: "other-request",
        upstream_request_id: "up-1",
        created_at: Math.floor(Date.now() / 1000),
        type: 2,
        model_name: "gpt-image-2",
        token_name: "default-token",
        group: "default",
        channel_name: "主渠道",
        quota: 250_000,
        prompt_tokens: 12,
        completion_tokens: 34,
        use_time: 3.5,
        content: "一只橘猫",
        other: { image_tokens: 56, model_price: 0.5 },
      }],
    },
  }));
  const png = pngBytes(64, 64);
  upstream.setRoute("/v1/images/generations/async", (req, res) => {
    res.writeHead(200, { ...JSON_HEADERS, "x-oneapi-request-id": "req-1" });
    res.end(JSON.stringify({ task_id: "task-relay-1" }));
  });
  upstream.setRoute("/v1/images/tasks/task-relay-1", jsonReply({ status: "SUCCESS" }));
  upstream.setRoute("/v1/images/tasks/task-relay-1/content", { status: 200, headers: { "content-type": "image/png" }, body: png });
  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1`, accessToken: "relay-token-123" } });
  await expect(page.getByRole("button", { name: "中转站余额，点击刷新" })).toContainText("¥12.34", { timeout: 10_000 });
  await generateAndWait(page, "一只橘猫", 1);
  const card = page.locator("[data-result-id]").first();
  await card.hover();
  const menuButton = card.getByRole("button", { name: "图片操作" });
  await menuButton.click();
  const logButton = page.getByRole("button", { name: "查看日志" });
  await logButton.click();
  const dialog = page.getByRole("dialog", { name: "中转站日志详情" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("没按请求 ID 精确匹配上，下面是时间窗内最近一条日志，可能不是这一次的调用。")).toBeVisible({ timeout: 10_000 });
  await expect(dialog.getByText("没读到中转站的 /api/status，金额按默认换算口径估算（显示为 ≈），仅供参考。")).toBeVisible();
  await expect(dialog.getByText("gpt-image-2", { exact: true })).toBeVisible();
  await expect(dialog.getByText("主渠道")).toBeVisible();
  await expect(dialog.getByText("default-token")).toBeVisible();
  await expect(dialog.getByText("图片输入", { exact: false }).or(dialog.getByText("图像", { exact: true }))).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(menuButton).toBeFocused();
});

test("legacy v4 history migrates once, catches up new rows and restores records", async ({ page }) => {
  const png = pngBytes(64, 64);
  const now = Date.now();
  const legacy = [
    {
      id: "legacy-1",
      createdAt: now - 60_000,
      mode: "standard",
      params: { prompt: "旧记录一只猫", model: "gpt-image-2", size: "1:1", quality: "1k", n: 1 },
      results: [{ id: "legacy-1-r1", b64_json: `data:image/png;base64,${png.toString("base64")}`, mime: "image/png", prompt: "旧记录一只猫", model: "gpt-image-2", size: "1:1", createdAt: now - 60_000 }],
    },
    {
      id: "legacy-2",
      createdAt: now - 30_000,
      mode: "banana",
      params: { prompt: "旧香蕉图", model: "gemini-nano-banana-3", size: "auto", quality: "1k", n: 1, mode: "banana" },
      results: [{ id: "legacy-2-r1", b64_json: `data:image/png;base64,${png.toString("base64")}`, mime: "image/png", prompt: "旧香蕉图", model: "gemini-nano-banana-3", size: "auto", createdAt: now - 30_000 }],
    },
  ];
  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` } });
  await seedLegacyV4(page, legacy);
  await page.reload();
  await expect(page.getByRole("button", { name: "生成", exact: true })).toBeVisible({ timeout: 20_000 });
  await openHistory(page);
  await expect(page.getByText(/共 2 条/)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("button", { name: "回填历史：旧香蕉图" })).toBeVisible();
  await expect(page.getByRole("button", { name: "回填历史：旧记录一只猫" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect.poll(() => legacyHistoryCount(page)).toBe(0);
  const v5 = async () => (await readIndexedDb(page, "image-gen-db-v5", "history")) as Array<{ id: string }>;
  const migrated = await v5();
  expect(migrated.map((r) => r.id).sort()).toEqual(["legacy-1", "legacy-2"]);

  await openHistory(page);
  await page.getByRole("button", { name: "回填历史：旧记录一只猫" }).click();
  await expect(page.getByLabel("提示词")).toHaveValue("旧记录一只猫", { timeout: 10_000 });
  await expect(page.locator("[data-result-id]")).toHaveCount(1);
  await expect(page.getByRole("button", { name: /查看图片 1：旧记录一只猫/ })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.reload();
  await expect(page.getByRole("button", { name: "生成", exact: true })).toBeVisible({ timeout: 20_000 });
  await openHistory(page);
  await expect(page.getByText(/共 2 条/)).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press("Escape");
  expect((await v5()).length).toBe(2);

  await seedLegacyV4(page, [{
    id: "legacy-3",
    createdAt: now - 10_000,
    mode: "standard",
    params: { prompt: "新增旧记录", model: "gpt-image-2", size: "1:1", quality: "1k", n: 1 },
    results: [{ id: "legacy-3-r1", b64_json: png.toString("base64"), mime: "image/png", prompt: "新增旧记录", model: "gpt-image-2", size: "1:1", createdAt: now - 10_000 }],
  }]);
  await page.reload();
  await expect(page.getByRole("button", { name: "生成", exact: true })).toBeVisible({ timeout: 20_000 });
  await openHistory(page);
  await expect(page.getByText(/共 3 条/)).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => legacyHistoryCount(page)).toBe(0);
  expect((await v5()).length).toBe(3);
});

test("balance chip does not poll on a timer", async ({ page }) => {
  upstream.setRoute("/api/user/self", jsonReply({ data: { quota: 500_000, used_quota: 0, request_count: 0 } }));
  upstream.setRoute("/api/status", jsonReply({ data: { quota_per_unit: 500000, display_in_currency: true } }));
  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1`, accessToken: "relay-token-123" } });
  await expect(page.getByRole("button", { name: "中转站余额，点击刷新" })).toContainText("¥1.00", { timeout: 10_000 });
  const countUser = () => upstream.requests.filter((r) => r.url.includes("/api/user/self")).length;
  const initial = countUser();
  expect(initial).toBe(1);
  await page.waitForTimeout(3000);
  expect(countUser()).toBe(initial);
  expect(upstream.requests.filter((r) => r.url.includes("/api/status")).length).toBe(1);
});
