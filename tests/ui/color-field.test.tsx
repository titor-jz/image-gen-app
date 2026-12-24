// @vitest-environment happy-dom
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ColorField, normalizeHex } from "@/components/controls/ColorField";

afterEach(cleanup);

function textbox(): HTMLInputElement {
  return screen.getByRole("textbox", { name: "主色" }) as HTMLInputElement;
}

function picker(): HTMLInputElement {
  return screen.getByLabelText("主色 取色器") as HTMLInputElement;
}

describe("normalizeHex", () => {
  it("trims and uppercases valid #RRGGBB values", () => {
    expect(normalizeHex("#aabbcc")).toBe("#AABBCC");
    expect(normalizeHex("  #AbCdEf\n")).toBe("#ABCDEF");
  });

  it("falls back for malformed values", () => {
    expect(normalizeHex("not-a-color")).toBe("#BB800C");
    expect(normalizeHex("#12345")).toBe("#BB800C");
    expect(normalizeHex("#1234567")).toBe("#BB800C");
    expect(normalizeHex("aabbcc")).toBe("#BB800C");
    expect(normalizeHex("#gggggg")).toBe("#BB800C");
    expect(normalizeHex("")).toBe("#BB800C");
  });

  it("normalizes a valid custom fallback and ignores an invalid fallback", () => {
    expect(normalizeHex("nope", "#abcdef")).toBe("#ABCDEF");
    expect(normalizeHex("nope", "also-bad")).toBe("#BB800C");
  });
});

describe("ColorField", () => {
  it("renders a native color input and a textbox with unique accessible names", () => {
    const { container } = render(
      <ColorField label="主色" value="#abcdef" onChange={() => {}} />,
    );
    expect(textbox().value).toBe("#ABCDEF");
    expect(picker().getAttribute("type")).toBe("color");
    expect(picker().value.toLowerCase()).toBe("#abcdef");
    expect(textbox().getAttribute("aria-label")).toBe("主色");
    expect(picker().getAttribute("aria-label")).toBe("主色 取色器");
    expect(textbox().getAttribute("aria-label")).not.toBe(picker().getAttribute("aria-label"));
    expect(container.querySelectorAll('input[type="range"]').length).toBe(0);
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("uses #BB800C as the shown value when the parent value is invalid", () => {
    render(<ColorField label="主色" value="not-a-color" onChange={() => {}} />);
    expect(textbox().value).toBe("#BB800C");
    expect(picker().value.toLowerCase()).toBe("#bb800c");
  });

  it("[UI-34] allows a draft while typing, reports invalid drafts, and emits only a complete uppercase hex", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<ColorField label="主色" value="#112233" onChange={onChange} />);

    await user.clear(textbox());
    expect(textbox().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("请输入 #RRGGBB");

    await user.type(textbox(), "#ff00");
    expect(screen.getByRole("alert").textContent).toBe("请输入 #RRGGBB");
    expect(textbox().getAttribute("aria-invalid")).toBe("true");
    expect(onChange).not.toHaveBeenCalled();

    await user.type(textbox(), "00");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("#FF0000");
    expect(textbox().value).toBe("#FF0000");
    expect(textbox().getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("resets an invalid draft to the last valid value on blur", async () => {
    const user = userEvent.setup();
    render(<ColorField label="主色" value="#112233" onChange={() => {}} />);

    await user.clear(textbox());
    await user.type(textbox(), "not-hex");
    expect(textbox().value).toBe("not-hex");
    expect(textbox().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("请输入 #RRGGBB");

    await user.tab();
    expect(textbox().value).toBe("#112233");
    expect(textbox().getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not overwrite a focused draft when the parent value changes, then syncs after blur", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ColorField label="主色" value="#112233" onChange={() => {}} />,
    );
    await user.click(textbox());
    fireEvent.change(textbox(), { target: { value: "#1122337" } });
    expect(textbox().value).toBe("#1122337");

    rerender(<ColorField label="主色" value="#abcdef" onChange={() => {}} />);
    expect(textbox().value).toBe("#1122337");

    await user.tab();
    expect(textbox().value).toBe("#ABCDEF");
  });

  it("syncs the draft when the parent value changes while not focused", () => {
    const { rerender } = render(
      <ColorField label="主色" value="#112233" onChange={() => {}} />,
    );
    expect(textbox().value).toBe("#112233");

    rerender(<ColorField label="主色" value="#abcdef" onChange={() => {}} />);
    expect(textbox().value).toBe("#ABCDEF");
    expect(picker().value.toLowerCase()).toBe("#abcdef");
  });

  it("does not sync an invalid parent value over an existing draft", () => {
    const { rerender } = render(
      <ColorField label="主色" value="#112233" onChange={() => {}} />,
    );

    rerender(<ColorField label="主色" value="not-a-color" onChange={() => {}} />);
    expect(textbox().value).toBe("#112233");
    expect(picker().value.toLowerCase()).toBe("#bb800c");
  });

  it("emits an uppercase hex and updates the text when the native picker changes", () => {
    const onChange = vi.fn();
    render(<ColorField label="主色" value="#112233" onChange={onChange} />);

    fireEvent.change(picker(), { target: { value: "#ff0000" } });
    expect(onChange).toHaveBeenCalledWith("#FF0000");
    expect(textbox().value).toBe("#FF0000");
    expect(textbox().getAttribute("aria-invalid")).toBe("false");
  });

  it("disables both inputs and forwards id to the text input", () => {
    render(
      <ColorField
        label="主色"
        value="#112233"
        onChange={() => {}}
        id="brand-color"
        disabled
      />,
    );
    expect(textbox().id).toBe("brand-color");
    expect(textbox().disabled).toBe(true);
    expect(picker().disabled).toBe(true);
  });

  it("lets the native picker report its initial color and shows a fallback for a 3-digit value", () => {
    render(<ColorField label="主色" value="#fff" onChange={() => {}} />);
    expect(textbox().value).toBe("#BB800C");
    expect(picker().value.toLowerCase()).toBe("#bb800c");
  });

  it("allows an optional color to remain blank and be cleared without falling back", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [value, setValue] = React.useState("#112233");
      return <ColorField label="主色" value={value} onChange={setValue} allowEmpty />;
    }
    const view = render(<Harness />);
    expect(screen.getByRole("button", { name: "清除主色" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "清除主色" }));
    expect(textbox().value).toBe("");
    expect(screen.queryByRole("button", { name: "清除主色" })).toBeNull();
    expect(textbox().getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.tab();
    expect(textbox().value).toBe("");
    await user.type(textbox(), "#abcdef");
    expect(textbox().value).toBe("#ABCDEF");
    await user.clear(textbox());
    await user.tab();
    expect(textbox().value).toBe("");
    await user.type(textbox(), "bad");
    await user.tab();
    expect(textbox().value).toBe("");
    view.unmount();
    render(<ColorField label="主色" value="" onChange={() => {}} allowEmpty />);
    expect(textbox().value).toBe("");
    expect(textbox().getAttribute("placeholder")).toBe("留空则不指定");
    expect(textbox().getAttribute("aria-invalid")).toBe("false");
  });
});
