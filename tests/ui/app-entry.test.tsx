// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const handleApiSpy = vi.hoisted(() => vi.fn());
const httpClientStub = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "--font-geist-sans" }),
  Geist_Mono: () => ({ variable: "--font-geist-mono" }),
}));
vi.mock("@/components/app/EngineProvider", () => ({
  EngineProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/components/app/BackStackProvider", () => ({
  BackStackProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/components/app/ThemeScript", () => ({ ThemeScript: () => null }));
vi.mock("@/components/ui/sonner", () => ({ Toaster: () => null }));
vi.mock("@/components/app/StudioPage", () => ({
  StudioPage: () => <main data-testid="studio">studio</main>,
}));
vi.mock("@/components/probe/BananaProbePage", () => ({
  BananaProbePage: () => <main data-testid="probe">probe</main>,
}));
vi.mock("@/lib/server/app", () => ({ handleApi: handleApiSpy }));
vi.mock("@/lib/server/http", () => ({ createHttpClient: () => httpClientStub }));

import RootLayout, { metadata, viewport } from "@/app/layout";
import Page from "@/app/page";
import ProbePage, { metadata as probeMetadata } from "@/app/banana-probe/page";
import manifest from "@/app/manifest";
import { GET, POST, runtime } from "@/app/api/[[...path]]/route";

afterEach(() => {
  handleApiSpy.mockReset();
  httpClientStub.request.mockReset();
});

describe("app entry files", () => {
  it("renders the root layout shell with theme and PWA metadata", () => {
    const html = renderToStaticMarkup(RootLayout({ children: <span>body-child</span> }));
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain("--font-geist-sans");
    expect(html).toContain("--font-geist-mono");
    expect(html).toContain("body-child");
    expect(metadata.title).toBe("AI Image Gen");
    expect(viewport.viewportFit).toBe("cover");
    expect(viewport.themeColor).toHaveLength(2);
  });

  it("renders the studio and banana-probe pages", () => {
    expect(renderToStaticMarkup(<Page />)).toContain("studio");
    expect(renderToStaticMarkup(<ProbePage />)).toContain("probe");
    expect(probeMetadata.title).toBe("香蕉能力探测");
  });

  it("describes the PWA manifest", () => {
    const result = manifest();
    expect(result.name).toBe("AI Image Gen");
    expect(result.display).toBe("standalone");
    expect(result.start_url).toBe("/");
    expect(result.icons?.map((icon) => icon.src)).toEqual([
      "/icons/icon-192.png",
      "/icons/icon-192.png",
      "/icons/icon-512.png",
      "/icons/icon-512.png",
    ]);
  });

  it("forwards GET and POST through the shared catch-all API adapter", async () => {
    handleApiSpy.mockImplementation(async () => new Response("ok"));
    const context = { params: Promise.resolve({ path: ["models"] }) };
    const request = new Request("http://localhost/api/models");
    const getRes = await GET(request, context);
    const postRes = await POST(request, context);
    expect(runtime).toBe("nodejs");
    expect(getRes.status).toBe(200);
    expect(postRes.status).toBe(200);
    expect(handleApiSpy).toHaveBeenCalledTimes(2);
    expect(handleApiSpy).toHaveBeenNthCalledWith(1, request, ["models"], {
      env: process.env,
      http: httpClientStub,
      now: Date.now,
    });
    expect(handleApiSpy.mock.calls[1]?.[1]).toEqual(["models"]);
    expect(handleApiSpy.mock.calls[0]?.[2].http).toBe(httpClientStub);
    expect(handleApiSpy.mock.calls[1]?.[2].http).toBe(httpClientStub);
  });
});
