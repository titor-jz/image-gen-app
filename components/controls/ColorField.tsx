"use client";

import * as React from "react";
import { Palette } from "lucide-react";
import { cn } from "@/lib/utils";

const HEX_PATTERN = /^#[0-9a-f]{6}$/i;
const FALLBACK_HEX = "#BB800C";

export function normalizeHex(value: string, fallback = FALLBACK_HEX): string {
  const trimmed = value.trim();
  if (HEX_PATTERN.test(trimmed)) return trimmed.toUpperCase();
  const fallbackTrimmed = fallback.trim();
  return HEX_PATTERN.test(fallbackTrimmed) ? fallbackTrimmed.toUpperCase() : FALLBACK_HEX;
}

export type ColorFieldProps = {
  label: string;
  value: string;
  onChange: (hex: string) => void;
  id?: string;
  disabled?: boolean;
  /** 允许留空（例如可选主色）；空值不再回退到示例色。 */
  allowEmpty?: boolean;
  className?: string;
};

export function ColorField({
  label,
  value,
  onChange,
  id,
  disabled = false,
  allowEmpty = false,
  className,
}: ColorFieldProps) {
  const uid = React.useId();
  const inputId = id ?? `${uid}-hex`;
  const errorId = `${uid}-error`;
  const [draft, setDraft] = React.useState(() => (allowEmpty && value.trim() === "" ? "" : normalizeHex(value)));
  const [focused, setFocused] = React.useState(false);
  const invalid = !(allowEmpty && draft.trim() === "") && !HEX_PATTERN.test(draft.trim());
  const hasColor = HEX_PATTERN.test(value.trim());
  const neutralPicker = allowEmpty && !hasColor;
  const pickerColor = normalizeHex(value);

  React.useEffect(() => {
    // Sync only a valid controlled value into an inactive field; never clobber a draft
    // while the user is editing it.
    if (focused) return;
    if (allowEmpty && value.trim() === "") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- controlled empty value sync
      setDraft("");
      return;
    }
    if (!HEX_PATTERN.test(value.trim())) return;
    setDraft(normalizeHex(value));
  }, [value, focused, allowEmpty]);

  function handleTextChange(event: React.ChangeEvent<HTMLInputElement>) {
    const next = event.target.value;
    const trimmed = next.trim();
    if (allowEmpty && trimmed === "") {
      setDraft("");
      onChange("");
      return;
    }
    setDraft(next);
    if (HEX_PATTERN.test(trimmed)) {
      const normalized = trimmed.toUpperCase();
      setDraft(normalized);
      onChange(normalized);
    }
  }

  function handleBlur() {
    setFocused(false);
    if (allowEmpty && (draft.trim() === "" || value.trim() === "")) {
      setDraft("");
      return;
    }
    setDraft(normalizeHex(value));
  }

  function handlePickerChange(event: React.ChangeEvent<HTMLInputElement>) {
    const normalized = normalizeHex(event.target.value);
    setDraft(normalized);
    onChange(normalized);
  }

  return (
    <div className={cn("flex flex-col gap-1.5", className)} data-slot="color-field">
      <span className="text-xs font-medium leading-none text-foreground">{label}</span>
      <div className="flex items-center gap-2">
        <label
          data-empty={neutralPicker ? "true" : undefined}
          className={cn("relative block h-8 w-10 shrink-0 overflow-hidden rounded-md border border-input focus-within:ring-2 focus-within:ring-ring", disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer")}
        >
          {neutralPicker ? (
            <Palette aria-hidden="true" className="pointer-events-none absolute inset-0 m-auto h-4 w-4 text-muted-foreground" />
          ) : (
            <span aria-hidden="true" className="pointer-events-none absolute inset-0" style={{ backgroundColor: pickerColor }} />
          )}
          <input
            type="color"
            aria-label={`${label} 取色器`}
            value={pickerColor}
            onChange={handlePickerChange}
            disabled={disabled}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
          />
        </label>
        <input
          id={inputId}
          type="text"
          aria-label={label}
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          value={draft}
          onChange={handleTextChange}
          onFocus={() => setFocused(true)}
          onBlur={handleBlur}
          disabled={disabled}
          placeholder={allowEmpty ? "留空则不指定" : "#RRGGBB"}
          autoComplete="off"
          spellCheck={false}
          className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2.5 py-1 font-mono text-xs uppercase text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive"
        />
        {allowEmpty && value.trim() !== "" ? (
          <button
            type="button"
            aria-label={`清除${label}`}
            onClick={() => { setDraft(""); onChange(""); }}
            disabled={disabled}
            className="shrink-0 rounded px-1.5 py-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:pointer-events-none disabled:opacity-50"
          >
            清除
          </button>
        ) : null}
      </div>
      {invalid ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          请输入 #RRGGBB
        </p>
      ) : null}
    </div>
  );
}
