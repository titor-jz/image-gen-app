"use client";

import * as React from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type CopyButtonProps = {
  text: string;
  label: string;
  copiedLabel?: string;
  className?: string;
  variant?: "ghost" | "outline" | "default";
};

const FEEDBACK_MS = 1500;

export function CopyButton({
  text,
  label,
  copiedLabel = "已复制",
  className,
  variant = "ghost",
}: CopyButtonProps) {
  const [copied, setCopied] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = React.useRef(true);
  const requestRef = React.useRef(0);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  function handleClick() {
    requestRef.current += 1;
    const requestId = requestRef.current;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (!clipboard?.writeText) {
      setCopied(false);
      setFailed(true);
      return;
    }

    let pending: Promise<void>;
    try {
      pending = clipboard.writeText(text);
    } catch {
      setCopied(false);
      setFailed(true);
      return;
    }

    Promise.resolve(pending)
      .then(() => {
        if (!mountedRef.current || requestId !== requestRef.current) return;
        setFailed(false);
        setCopied(true);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          if (mountedRef.current) setCopied(false);
        }, FEEDBACK_MS);
      })
      .catch(() => {
        if (!mountedRef.current || requestId !== requestRef.current) return;
        setCopied(false);
        setFailed(true);
      });
  }

  const title = copied ? copiedLabel : failed ? "复制失败，请手动复制" : label;
  const status = copied ? copiedLabel : failed ? "复制失败" : "";

  return (
    <>
      <Button
        type="button"
        variant={variant}
        size="icon-sm"
        aria-label={label}
        title={title}
        data-copied={copied ? "true" : "false"}
        onClick={handleClick}
        className={cn("shrink-0", className)}
      >
        {copied ? (
          <Check className="size-3.5" aria-hidden="true" />
        ) : (
          <Copy className="size-3.5" aria-hidden="true" />
        )}
      </Button>
      <span role="status" aria-live="polite" className="sr-only">
        {status}
      </span>
    </>
  );
}
