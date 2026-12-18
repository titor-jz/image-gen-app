"use client";

import * as React from "react";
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
  className?: string;
};

export function ColorField({
  label,
  value,
  onChange,
  id,
  disabled = false,
  className,
}: ColorFieldProps) {
  const uid = React.useId();
  const inputId = id ?? `${uid}-hex`;
  const errorId = `${uid}-error`;
  const [draft, setDraft] = React.useState(() => normalizeHex(value));
  const [focused, setFocused] = React.useState(false);
  const invalid = !HEX_PATTERN.test(draft.trim());

  React.useEffect(() => {
    // Sync only a valid controlled value into an inactive field; never clobber a draft
    // while the user is editing it.
    if (focused || !HEX_PATTERN.test(value.trim())) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- controlled value sync
    setDraft(normalizeHex(value));
  }, [value, focused]);

  function handleTextChange(event: React.ChangeEvent<HTMLInputElement>) {
    const next = event.target.value;
    setDraft(next);
    const trimmed = next.trim();
    if (HEX_PATTERN.test(trimmed)) {
      const normalized = trimmed.toUpperCase();
      setDraft(normalized);
      onChange(normalized);
    }
  }

  function handleBlur() {
    setFocused(false);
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
        <input
          type="color"
          aria-label={`${label} 取色器`}
          value={normalizeHex(value)}
          onChange={handlePickerChange}
          disabled={disabled}
          className="h-8 w-10 shrink-0 cursor-pointer rounded-md border border-input bg-transparent p-1 disabled:cursor-not-allowed disabled:opacity-50"
        />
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
          placeholder="#RRGGBB"
          autoComplete="off"
          spellCheck={false}
          className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2.5 py-1 font-mono text-xs uppercase text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive"
        />
      </div>
      {invalid ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          请输入 #RRGGBB
        </p>
      ) : null}
    </div>
  );
}

