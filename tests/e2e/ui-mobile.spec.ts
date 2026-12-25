import { test, expect, type Page } from "@playwright/test";
import { createMockUpstream, type MockUpstream } from "../helpers/mockUpstream";
import { generateAndWait, pngBytes, seedApp } from "./helpers";

let upstream: MockUpstream;
const errors: string[] = [];

const MODELS = { data: [{ id: "gpt-image-2" }, { id: "gemini-nano-banana-3" }, { id: "gpt-image-1" }] };

test.beforeEach(async ({ page }) => {
  errors.length = 0;
  page.on("pageerror", (error) => errors.push("pageerror: " + String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push("console: " + message.text());
  });
  upstream = await createMockUpstream();
  upstream.setRoute("/v1/models", {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(MODELS),
  });
});

test.afterEach(async () => {
  await upstream.close();
  expect(errors, "browser errors:\n" + errors.join("\n")).toEqual([]);
});

const isMobileViewport = (page: Page) => (page.viewportSize()?.width ?? 1280) < 500;

async function swipe(page: Page, dx: number, dy: number): Promise<void> {
  await page.locator("[data-viewer-stage]").evaluate(
    (element, delta) => {
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const makeTouch = (cx: number, cy: number) =>
        new Touch({ identifier: 1, target: element, clientX: cx, clientY: cy });
      const fire = (type: string, touches: Touch[], changed: Touch[]) => {
        element.dispatchEvent(
          new TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            touches,
            targetTouches: touches,
            changedTouches: changed,
          }),
        );
      };
      const start = makeTouch(x, y);
      fire("touchstart", [start], [start]);
      const end = makeTouch(x + delta.dx, y + delta.dy);
      fire("touchmove", [end], [end]);
      fire("touchend", [], [end]);
    },
    { dx, dy },
  );
}

test("security headers are applied to pages and API responses", async ({ request }) => {
  for (const path of ["/", "/api/models"]) {
    const response = await request.get(path);
    const headers = response.headers();
    expect(headers["x-content-type-options"], path).toBe("nosniff");
    expect(headers["x-frame-options"], path).toBe("DENY");
    expect(headers["referrer-policy"], path).toBe("strict-origin-when-cross-origin");
    expect(headers["permissions-policy"], path).toBe("camera=(), microphone=(), geolocation=()");
    const csp = headers["content-security-policy"] ?? "";
    for (const directive of ["frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'"]) {
      expect(csp, path).toContain(directive);
    }
  }
});

async function generateTwoSyncResults(page: Page): Promise<void> {
  const png = pngBytes(64, 64);
  upstream.setRoute("/v1/images/generations/async", { status: 404, body: "not found" });
  upstream.setRoute("/v1/images/generations", {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }),
  });
  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` } });
  await generateAndWait(page, "第一张预览", 1);
  await generateAndWait(page, "第二张预览", 2);
}

test("layout has no horizontal overflow and header buttons open scrollable settings", async ({ page }) => {
  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` } });

  const widths = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(widths.scrollWidth).toBeLessThanOrEqual(widths.innerWidth);

  await expect(page.getByRole("button", { name: "历史记录" })).toBeVisible();
  await expect(page.getByRole("button", { name: "设置" })).toBeVisible();
  const themeButton = page.getByRole("button", { name: "切换主题" });
  await expect(themeButton).toBeVisible();
  await themeButton.click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await themeButton.click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);

  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();
  const overflowY = await dialog.evaluate((element) => getComputedStyle(element).overflowY);
  expect(["auto", "scroll"]).toContain(overflowY);
  await expect(page.getByRole("tab", { name: "GPT生图节点" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "香蕉生图节点" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "提示词优化" })).toBeVisible();
  const tabWidths = await dialog.getByRole("tablist").evaluate((element) => ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }));
  expect(tabWidths.scrollWidth).toBeLessThanOrEqual(tabWidths.clientWidth);
  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect(dialog).toBeHidden();
});

test("viewer supports keyboard navigation and touch gestures with focus restore", async ({ page }) => {
  await generateTwoSyncResults(page);
  const opener = page.locator("[data-result-id]").first().getByRole("button", { name: /查看图片/ });

  if (isMobileViewport(page)) {
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "图片预览" });
    await expect(dialog).toBeVisible();
    const locked = await page.evaluate(() => {
      const style = document.body.style;
      return style.overflow === "hidden" || style.overflowY === "hidden" || getComputedStyle(document.body).overflow === "hidden";
    });
    expect(locked).toBe(true);
    await expect(dialog.getByText("1 / 2")).toBeVisible();
    await swipe(page, -120, 0);
    await expect(dialog.getByText("2 / 2")).toBeVisible();
    await swipe(page, 0, 200);
    await expect(dialog).toBeHidden();
    const unlocked = await page.evaluate(() => {
      const style = document.body.style;
      return !(style.overflow === "hidden" || style.overflowY === "hidden" || getComputedStyle(document.body).overflow === "hidden");
    });
    expect(unlocked).toBe(true);
    await opener.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "关闭" }).click();
    await expect(dialog).toBeHidden();
    return;
  }

  await opener.click();
  const dialog = page.getByRole("dialog", { name: "图片预览" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("1 / 2")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByText("2 / 2")).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(dialog.getByText("1 / 2")).toBeVisible();
  await page.keyboard.press("+");
  await expect(dialog.getByRole("button", { name: "复位到 100%" })).toHaveText("125%");
  await page.keyboard.press("-");
  await expect(dialog.getByRole("button", { name: "复位到 100%" })).toHaveText("100%");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test("dark theme is applied during first parse without errors", async ({ page }) => {
  await page.addInitScript(() => {
    const probe = { readyStateAtDark: null as string | null };
    (window as unknown as { __themeProbe?: typeof probe }).__themeProbe = probe;
    const check = () => {
      if (probe.readyStateAtDark === null && document.documentElement?.classList.contains("dark")) {
        probe.readyStateAtDark = document.readyState;
      }
    };
    new MutationObserver(check).observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class"],
    });
    document.addEventListener("DOMContentLoaded", check);
  });
  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` }, theme: "dark" });
  await expect(page.locator("html")).toHaveClass(/dark/);
  const probe = await page.evaluate(
    () => (window as unknown as { __themeProbe?: { readyStateAtDark: string | null } }).__themeProbe
  );
  expect(probe?.readyStateAtDark).toBe("loading");
  const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(background).not.toBe("rgb(255, 255, 255)");
});

test("@ mention inserts the reference tag and ignores IME composition Enter", async ({ page }) => {
  await seedApp(page, { profile: { baseUrl: `${upstream.baseUrl}/v1` } });
  await page.locator('input[type="file"]').setInputFiles([
    { name: "first.png", mimeType: "image/png", buffer: pngBytes(48, 48) },
  ]);
  await expect(page.getByText("1 / 8 张参考")).toBeVisible();

  const editor = page.getByLabel("提示词");
  await editor.click();
  await page.keyboard.type("画 @");
  const listbox = page.getByRole("listbox", { name: "选择参考图片" });
  await expect(listbox).toBeVisible();
  await expect(listbox.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(editor).toHaveValue("画 @图1 ");
  await expect(listbox).toHaveCount(0);

  await editor.fill("测试 @");
  await expect(listbox).toBeVisible();
  await editor.evaluate((element) => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  });
  await page.keyboard.press("Enter");
  await expect(editor).not.toHaveValue("测试 @图1 ");
  await editor.evaluate((element) => {
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
  await editor.fill("测试 @");
  await expect(listbox).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(editor).toHaveValue("测试 @图1 ");
});

test("banana result action panel is usable on mobile without horizontal overflow", async ({ page }) => {
  const png = pngBytes(64, 64);
  upstream.setRoute("/v1beta/models/gemini-nano-banana-3:generateContent", {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png.toString("base64") } }] } }] }),
  });
  await seedApp(page, {
    profile: { baseUrl: `${upstream.baseUrl}/v1` },
    settings: { defaultModel: "gemini-nano-banana-3", mode: "banana" },
  });
  await generateAndWait(page, "手机端操作面板", 1);
  const card = page.locator("[data-result-id]").first();
  await card.getByRole("button", { name: "图片操作" }).click();
  const menu = page.getByRole("dialog", { name: "图片操作" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("button", { name: /局部重绘…/ })).toBeVisible();
  await expect(menu.getByRole("button", { name: /^4K 重绘/ })).toBeVisible();
  const overflow = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
  const box = await menu.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(overflow.innerWidth);
  await menu.getByRole("button", { name: /^4K 重绘/ }).click();
  await expect(page.getByRole("button", { name: "确认 4K 重绘" })).toBeVisible();
  await page.getByRole("button", { name: "取消" }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
