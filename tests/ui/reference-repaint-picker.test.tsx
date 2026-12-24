// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReferenceRepaintPicker } from "@/components/overlays/ReferenceRepaintPicker";
import type { ReferenceItem } from "@/lib/client/state";

afterEach(() => { cleanup(); document.body.style.overflow = ""; });

const refs: ReferenceItem[] = [{ id: "a", label: 1, blob: new File(["x"], "a.png", { type: "image/png" }), mime: "image/png", width: 10, height: 10, sha256: "h", previewUrl: "blob:a", fileName: "a.png" }];

describe("ReferenceRepaintPicker", () => {
  it("[EDIT-09] picks a reference with a keyboard button and lets the user upload", async () => {
    const onPick = vi.fn();
    render(<ReferenceRepaintPicker open references={refs} onClose={vi.fn()} onPick={onPick} onAddFiles={vi.fn()} />);
    const pick = screen.getByRole("button", { name: "对参考图 1 局部重绘" });
    await userEvent.click(pick);
    expect(onPick).toHaveBeenCalledWith("a");
    expect(screen.getByRole("button", { name: "上传新参考图" })).toBeTruthy();
  });

  it("[EDIT-09] shows an empty hint when there are no references", () => {
    render(<ReferenceRepaintPicker open references={[]} onClose={vi.fn()} onPick={vi.fn()} onAddFiles={vi.fn()} />);
    expect(screen.getByText("还没有参考图，先上传一张。")).toBeTruthy();
  });
});
