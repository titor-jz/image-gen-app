"use client";

import * as React from "react";
import { Copy } from "lucide-react";
import { CopyButton } from "@/components/controls/CopyButton";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export type SecretInputProps = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  id?: string;
  placeholder?: string;
  disabled?: boolean;
  autoComplete?: string;
  className?: string;
};

export function SecretInput({
  label,
  value,
  onChange,
  id,
  placeholder,
  disabled = false,
  autoComplete = "off",
  className,
}: SecretInputProps) {
  const generatedId = React.useId();
  const inputId = id ?? `${generatedId}-secret`;
  const [shown, setShown] = React.useState(false);
  const copyDisabled = disabled || !value;
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)} data-slot="secret-input">
      <label htmlFor={inputId} className="text-xs font-medium leading-none text-foreground">
        {label}
      </label>
      <div className="flex min-w-0 items-center gap-1">
        <Input
          id={inputId}
          type={shown ? "text" : "password"}
          autoComplete={autoComplete}
          spellCheck={false}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          className="min-w-0 flex-1"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`${shown ? "隐藏" : "显示"} ${label}`}
          aria-pressed={shown}
          disabled={disabled}
          onClick={() => setShown((current) => !current)}
        >
          {shown ? <span aria-hidden="true" className="text-[10px] font-semibold">隐</span> : <span aria-hidden="true" className="text-[10px] font-semibold">显</span>}
        </Button>
        {copyDisabled ? (
          <Button type="button" variant="ghost" size="icon-sm" aria-label={`复制 ${label}`} disabled>
            <Copy aria-hidden="true" className="size-4" />
          </Button>
        ) : (
          <CopyButton text={value} label={`复制 ${label}`} copiedLabel="已复制" variant="ghost" />
        )}
      </div>
    </div>
  );
}
