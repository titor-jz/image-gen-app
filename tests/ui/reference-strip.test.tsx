// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReferenceStrip } from "@/components/input/ReferenceStrip";
import type { ReferenceItem } from "@/lib/client/state";

type Props = ComponentProps<typeof ReferenceStrip>;

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  vi.restoreAllMocks();
});

function refItem(fileName: string, label: number, overrides: Partial<ReferenceItem> = {}): ReferenceItem {
  const id = fileName.slice(0, fileName.lastIndexOf("."));
  return {
    id, label, fileName,
    blob: new File(["x"], fileName, { type: "image/png" }),
    mime: "image/png", width: 10, height: 10, sha256: "h", previewUrl: `blob:${id}`,
    ...overrides,
  };
}

function stripProps(overrides: Partial<Props> = {}): Props {
  return {
    references: [], primaryId: null, refQuality: "auto",
    onRefQualityChange: vi.fn(), onAddFiles: vi.fn(), onRemove: vi.fn(), onSetPrimary: vi.fn(),
    error: null, ...overrides,
  };
}

function makeFile(name = "new.png", type = "image/png"): File {
  return new File(["x"], name, { type });
}

  it("[EDIT-09] shows the single reference-repaint entry only with references and a callback", async () => {
    const onRepaintReference = vi.fn();
    const first = render(<ReferenceStrip {...stripProps({ references: [refItem("a.png", 1)] })} />);
    expect(screen.queryByRole("button", { name: "局部重绘参考图" })).toBeNull();
    first.unmount();
    render(<ReferenceStrip {...stripProps({ references: [refItem("a.png", 1)], onRepaintReference })} />);
    await userEvent.click(screen.getByRole("button", { name: "局部重绘参考图" }));
    expect(onRepaintReference).toHaveBeenCalledTimes(1);
  });

  it("[EDIT-19] shows the reference-layer entry only with references and a callback", async () => {
    const onLayerReference = vi.fn();
    const first = render(<ReferenceStrip {...stripProps({ references: [refItem("a.png", 1)] })} />);
    expect(screen.queryByRole("button", { name: "参考图分层" })).toBeNull();
    first.unmount();
    render(<ReferenceStrip {...stripProps({ references: [refItem("a.png", 1)], onLayerReference })} />);
    await userEvent.click(screen.getByRole("button", { name: "参考图分层" }));
    expect(onLayerReference).toHaveBeenCalledTimes(1);
  });

describe("ReferenceStrip primary and delete controls", () => {
  it("[UI-03] exposes primary and delete controls as keyboard buttons", async () => {
    const props = stripProps({ references: [refItem("a.png", 1), refItem("b.png", 2)], primaryId: null });
    render(<ReferenceStrip {...props} />);
    await userEvent.click(screen.getByRole("button", { name: "设为修改主体 图2" }));
    expect(props.onSetPrimary).toHaveBeenCalledWith("b");
    await userEvent.click(screen.getByRole("button", { name: "删除 a.png" }));
    expect(props.onRemove).toHaveBeenCalledWith("a");
    expect(props.onSetPrimary).toHaveBeenCalledTimes(1);
  });

  it("renders label badges, filenames, count and lazy decoding images from previewUrl", () => {
    const props = stripProps({ references: [refItem("a.png", 3), refItem("b.png", 7)] });
    render(<ReferenceStrip {...props} />);
    expect(screen.getByText("图3")).toBeTruthy();
    expect(screen.getByText("图7")).toBeTruthy();
    expect(screen.getByText("a.png").getAttribute("title")).toBe("a.png");
    expect(screen.getByText("2 / 8 张参考")).toBeTruthy();
    expect(screen.getByText("点缩略图可指定「这次只改这张」")).toBeTruthy();

    const imgs = screen.getAllByRole("img");
    expect(imgs).toHaveLength(2);
    expect(imgs[0].getAttribute("src")).toBe("blob:a");
    expect(imgs[0].getAttribute("alt")).toBe("a.png");
    expect(imgs[0].getAttribute("loading")).toBe("lazy");
    expect(imgs[0].getAttribute("decoding")).toBe("async");
    expect(imgs[0].className).not.toMatch(/blur|scale/);
  });

  it("makes a single thumbnail non-interactive and shows neither primary hint", () => {
    render(<ReferenceStrip {...stripProps({ references: [refItem("only.png", 1)] })} />);
    expect(screen.queryByRole("button", { name: /修改主体/ })).toBeNull();
    const img = screen.getByRole("img", { name: "only.png" });
    expect(img.closest("button")).toBeNull();
    expect(screen.queryByText("点缩略图可指定「这次只改这张」")).toBeNull();
    expect(screen.queryByText("已指定「改这张」，其余图只作参考")).toBeNull();
    expect(screen.queryByText("改")).toBeNull();
  });

  it("marks the primary with 改, aria-pressed and old titles, and toggles via onSetPrimary", async () => {
    const user = userEvent.setup();
    const props = stripProps({ references: [refItem("a.png", 1), refItem("b.png", 2)], primaryId: "b" });
    render(<ReferenceStrip {...props} />);

    const primary = screen.getByRole("button", { name: "取消修改主体 图2" });
    expect(primary.getAttribute("aria-pressed")).toBe("true");
    expect(primary.getAttribute("title")).toBe("点一下取消「这次只改这张」");
    expect(screen.getAllByText("改")).toHaveLength(1);
    expect(screen.getByText("已指定「改这张」，其余图只作参考")).toBeTruthy();

    const other = screen.getByRole("button", { name: "设为修改主体 图1" });
    expect(other.getAttribute("aria-pressed")).toBe("false");
    expect(other.getAttribute("title")).toBe("点一下设为本轮要修改的那张，其余参考图只作参考");

    await user.click(other);
    expect(props.onSetPrimary).toHaveBeenCalledWith("a");
    await user.click(primary);
    expect(props.onSetPrimary).toHaveBeenLastCalledWith(null);
  });

  it("does not let the delete button bubble into primary selection", async () => {
    const user = userEvent.setup();
    const props = stripProps({ references: [refItem("a.png", 1), refItem("b.png", 2)], primaryId: "b" });
    render(<ReferenceStrip {...props} />);
    const del = screen.getByRole("button", { name: "删除 a.png" });
    expect(del.tagName).toBe("BUTTON");
    expect(del.getAttribute("type")).toBe("button");
    await user.click(del);
    expect(props.onRemove).toHaveBeenCalledWith("a");
    expect(props.onSetPrimary).not.toHaveBeenCalled();
  });

  it("activates primary and delete controls with the keyboard", async () => {
    const user = userEvent.setup();
    const props = stripProps({ references: [refItem("a.png", 1), refItem("b.png", 2)] });
    render(<ReferenceStrip {...props} />);

    const toggle = screen.getByRole("button", { name: "设为修改主体 图2" });
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(props.onSetPrimary).toHaveBeenCalledWith("b");

    const del = screen.getByRole("button", { name: "删除 b.png" });
    del.focus();
    await user.keyboard(" ");
    expect(props.onRemove).toHaveBeenCalledWith("b");
  });
});

describe("ReferenceStrip file input, drop and counts", () => {
  it("offers a hidden multiple image input with the agreed accept list and resets after selection", async () => {
    const user = userEvent.setup();
    const onAddFiles = vi.fn();
    const { container } = render(<ReferenceStrip {...stripProps({ onAddFiles })} />);
    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).toBeTruthy();
    expect(input!.getAttribute("accept")).toBe("image/jpeg,image/png,image/webp");
    expect(input!.multiple).toBe(true);
    expect(input!.className).toContain("hidden");

    const files = [makeFile("one.png"), makeFile("two.png")];
    await user.upload(input!, files);
    expect(onAddFiles).toHaveBeenCalledTimes(1);
    const received = onAddFiles.mock.calls[0][0] as File[];
    expect(received.map((f) => f.name)).toEqual(["one.png", "two.png"]);
    expect(input!.value).toBe("");
  });

  it("opens the hidden file input from the add button", async () => {
    const user = userEvent.setup();
    const { container } = render(<ReferenceStrip {...stripProps()} />);
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const clickSpy = vi.spyOn(input, "click").mockImplementation(() => {});
    await user.click(screen.getByRole("button", { name: "添加参考图" }));
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it("prevents default and highlights on dragover, resets on dragleave and accepts a drop", () => {
    const onAddFiles = vi.fn();
    render(<ReferenceStrip {...stripProps({ onAddFiles })} />);
    const addButton = screen.getByRole("button", { name: "添加参考图" });
    const dropped = makeFile("dropped.png");
    const dataTransfer = { files: [dropped], items: [], types: ["Files"] };

    const dragOverNotPrevented = fireEvent.dragOver(addButton, { dataTransfer });
    expect(dragOverNotPrevented).toBe(false);
    expect(addButton.getAttribute("data-dragging")).toBe("true");
    expect(addButton.className).toMatch(/primary/);

    fireEvent.dragLeave(addButton);
    expect(addButton.hasAttribute("data-dragging")).toBe(false);

    fireEvent.dragOver(addButton, { dataTransfer });
    const dropNotPrevented = fireEvent.drop(addButton, { dataTransfer });
    expect(dropNotPrevented).toBe(false);
    expect(onAddFiles).toHaveBeenCalledWith([dropped]);
    expect(addButton.hasAttribute("data-dragging")).toBe(false);
  });

  it("shows the empty prompt and the count with references", () => {
    const { rerender } = render(<ReferenceStrip {...stripProps()} />);
    expect(screen.getByText("拖入或 ⌘V 粘贴")).toBeTruthy();
    expect(screen.getByRole("button", { name: "添加参考图" })).toBeTruthy();
    expect(screen.queryByText("0 / 8 张参考")).toBeNull();

    rerender(<ReferenceStrip {...stripProps({ references: [refItem("a.png", 1)] })} />);
    expect(screen.getByText("1 / 8 张参考")).toBeTruthy();
    expect(screen.queryByText("拖入或 ⌘V 粘贴")).toBeNull();
  });

  it("hides the add control at eight references and shows 8 / 8 张参考", () => {
    const refs = Array.from({ length: 8 }, (_, i) => refItem(`f${i}.png`, i + 1));
    render(<ReferenceStrip {...stripProps({ references: refs })} />);
    expect(screen.queryByRole("button", { name: "添加参考图" })).toBeNull();
    expect(screen.getByText("8 / 8 张参考")).toBeTruthy();
  });
});

describe("ReferenceStrip quality, error and disabled states", () => {
  it("binds refQuality to the labelled SelectChip and reports changes", async () => {
    const user = userEvent.setup();
    const onRefQualityChange = vi.fn();
    render(<ReferenceStrip {...stripProps({ refQuality: "auto", onRefQualityChange })} />);

    const chip = screen.getByRole("combobox", { name: "参考图清晰度" });
    expect(chip.textContent).toContain("自动压缩");
    await user.click(chip);
    const listbox = await screen.findByRole("listbox");
    const options = within(listbox).getAllByRole("option");
    expect(options.map((option) => option.textContent?.trim())).toEqual(["自动压缩", "高清压缩", "原图直传"]);
    await user.click(options[1]);
    expect(onRefQualityChange).toHaveBeenCalledWith("hd");
  });

  it("renders a non-empty error as an alert paragraph and removes it when cleared", () => {
    const message = "原图超过 4MB，请改用「高清压缩」或「自动压缩」";
    const { rerender } = render(<ReferenceStrip {...stripProps({ error: message })} />);
    const alert = screen.getByRole("alert");
    expect(alert.tagName).toBe("P");
    expect(alert.textContent).toBe(message);
    rerender(<ReferenceStrip {...stripProps({ error: null })} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("disables all interactive controls when disabled", () => {
    const { container } = render(<ReferenceStrip {...stripProps({
      references: [refItem("a.png", 1), refItem("b.png", 2)], primaryId: "b", disabled: true,
    })} />);
    expect(screen.getByRole("button", { name: "取消修改主体 图2" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "删除 a.png" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "添加参考图" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("combobox", { name: "参考图清晰度" }).hasAttribute("disabled")).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(true);
  });
});