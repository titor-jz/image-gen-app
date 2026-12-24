"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { AtSign, Eraser, Loader2, Wand2 } from "lucide-react";
import { useBackLayer } from "@/components/app/BackStackProvider";
import type { ReferenceItem } from "@/lib/client/state";
import { MAX_PROMPT_CHARS } from "@/lib/core/rules";
import { useAutoGrowTextarea } from "./useAutoGrowTextarea";

type MentionReference = Pick<ReferenceItem, "label" | "fileName" | "previewUrl">;
export type PromptEditorProps = {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  references: MentionReference[];
  onOptimize?: () => void;
  optimizeLoading?: boolean;
  onPasteImage?: (file: File) => void;
  disabled?: boolean;
  className?: string;
};

type MentionState = {
  open: boolean;
  query: string;
  pos: number;
  index: number;
  left: number;
  top: number;
  width: number;
};

const MENTION_QUERY_LIMIT = 40;
const MENTION_MIN_WIDTH = 224;
const MENTION_GAP = 6;

const CLOSED_MENTION: MentionState = {
  open: false,
  query: "",
  pos: 0,
  index: 0,
  left: 0,
  top: 0,
  width: MENTION_MIN_WIDTH,
};

function mentionRect(el: HTMLTextAreaElement | null): Pick<MentionState, "left" | "top" | "width"> {
  const rect = el?.getBoundingClientRect();
  if (!rect) return { left: 0, top: 0, width: MENTION_MIN_WIDTH };
  return { left: rect.left, top: rect.bottom + MENTION_GAP, width: Math.max(MENTION_MIN_WIDTH, rect.width) };
}

function filterReferences(references: MentionReference[], query: string): MentionReference[] {
  const q = query.trim().toLowerCase();
  if (!q) return references;
  return references.filter((reference) => {
    const label = `图${reference.label}`.toLowerCase();
    return (
      reference.fileName.toLowerCase().includes(q) ||
      label.includes(q) ||
      String(reference.label) === q
    );
  });
}

export function PromptEditor({
  value,
  onChange,
  onSubmit,
  references,
  onOptimize,
  optimizeLoading = false,
  onPasteImage,
  disabled = false,
  className,
}: PromptEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const composingRef = useRef(false);
  const valueRef = useRef(value);
  const [mentions, setMentions] = useState<MentionState>(CLOSED_MENTION);
  const layerId = useId();
  const mentionListboxId = `mention-listbox-${layerId}`;
  const mentionOptionId = (label: number) => `mention-option-${layerId}-${label}`;

  useAutoGrowTextarea(textareaRef, value);

  // Keep the latest committed value for handlers that run after a state change.
  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  const closeMentions = useCallback(() => {
    setMentions((prev) => (prev.open ? CLOSED_MENTION : prev));
  }, []);

  useBackLayer(`prompt-editor-mentions:${layerId}`, mentions.open, closeMentions);

  useEffect(() => {
    if (!mentions.open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (popupRef.current?.contains(event.target as Node)) return;
      closeMentions();
    };
    const handleScrollOrResize = () => closeMentions();

    document.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("scroll", handleScrollOrResize, true);
    window.addEventListener("resize", handleScrollOrResize);

    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("scroll", handleScrollOrResize, true);
      window.removeEventListener("resize", handleScrollOrResize);
    };
  }, [mentions.open, closeMentions]);

  const candidates = useMemo(
    () => filterReferences(references, mentions.query),
    [mentions.query, references],
  );
  const activeIndex = candidates.length === 0 ? 0 : Math.min(mentions.index, candidates.length - 1);
  const activeOptionId =
    mentions.open && candidates.length > 0 ? mentionOptionId(candidates[activeIndex].label) : undefined;

  const syncMentionRect = useCallback(() => {
    setMentions((prev) => {
      if (!prev.open) return prev;
      const rect = mentionRect(textareaRef.current);
      if (prev.left === rect.left && prev.top === rect.top && prev.width === rect.width) return prev;
      return { ...prev, ...rect };
    });
  }, []);

  // useAutoGrowTextarea schedules its measure in the next animation frame.
  // Effect order puts this callback after that measurement, so the popup follows
  // the textarea's new bottom edge rather than its pre-grow height.
  useEffect(() => {
    if (!mentions.open) return;
    if (typeof requestAnimationFrame === "function") {
      const frame = requestAnimationFrame(syncMentionRect);
      return () => cancelAnimationFrame(frame);
    }
    syncMentionRect();
    return undefined;
  }, [mentions.open, value, syncMentionRect]);

  const pickMention = (reference: MentionReference, pos: number) => {
    const current = valueRef.current;
    const before = current.slice(0, pos);
    const atIndex = before.lastIndexOf("@");
    const start = atIndex === -1 ? pos : atIndex;
    const tag = `@图${reference.label} `;
    const next = `${current.slice(0, start)}${tag}${current.slice(pos)}`;
    valueRef.current = next;
    onChange(next);
    setMentions(CLOSED_MENTION);

    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      const caret = Math.min(start + tag.length, textarea.value.length);
      textarea.setSelectionRange(caret, caret);
    }, 0);
  };

  const handleChange = (event: ReactChangeEvent<HTMLTextAreaElement>) => {
    const nextValue = event.target.value;
    const selectionStart = event.target.selectionStart;
    // selectionStart 0 is a real caret at the beginning; only an absent value
    // falls back to the end of the controlled value.
    const cursor = typeof selectionStart === "number" ? selectionStart : nextValue.length;
    valueRef.current = nextValue;
    onChange(nextValue);

    const textBeforeCursor = nextValue.slice(0, cursor);
    const atIndex = textBeforeCursor.lastIndexOf("@");
    const query = atIndex === -1 ? "" : textBeforeCursor.slice(atIndex + 1);
    if (atIndex === -1 || query.length > MENTION_QUERY_LIMIT || /\s/.test(query)) {
      if (mentions.open) closeMentions();
      return;
    }

    const rect = mentionRect(textareaRef.current);
    setMentions({ open: true, query, pos: cursor, index: 0, ...rect });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (disabled) return;
    const composing = composingRef.current || event.nativeEvent.isComposing;
    // Submit wins over the active candidate even while the listbox is open.
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !composing) {
      event.preventDefault();
      onSubmit();
      return;
    }
    if (mentions.open) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMentions();
        return;
      }
      if (candidates.length === 0) {
        // Let Tab continue to the next field, but do not leave an orphaned popup.
        if (event.key === "Tab" && !composing) closeMentions();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setMentions((prev) => ({
          ...prev,
          index: (Math.min(prev.index, candidates.length - 1) + step + candidates.length) % candidates.length,
        }));
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !composing) {
        event.preventDefault();
        pickMention(candidates[activeIndex], mentions.pos);
        return;
      }
    }
  };

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const clipboardData = event.clipboardData;
    let imageFile: File | null = null;
    if (clipboardData) {
      const files = Array.from(clipboardData.files ?? []);
      imageFile = files.find((file) => file.type.startsWith("image/")) ?? null;
      if (!imageFile) {
        for (const item of Array.from(clipboardData.items ?? [])) {
          if (!item.type.startsWith("image/")) continue;
          if (typeof item.getAsFile !== "function") continue;
          const file = item.getAsFile();
          if (file) {
            imageFile = file;
            break;
          }
        }
      }
    }
    if (!imageFile) return;
    event.preventDefault();
    onPasteImage?.(imageFile);
  };
  const mentionList =
    mentions.open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={popupRef}
            id={mentionListboxId}
            role="listbox"
            aria-label="选择参考图片"
            className="fixed z-[60] overflow-hidden rounded-[3px] border border-border bg-popover shadow-xl animate-fade-up"
            style={{ left: mentions.left, top: mentions.top, width: mentions.width }}
          >
            <div className="flex items-center gap-1.5 border-b border-border/60 px-2.5 py-2 text-xs text-muted-foreground">
              <AtSign className="h-3.5 w-3.5" aria-hidden="true" />
              <span>选择参考图片（{candidates.length} 张）</span>
            </div>
            <div className="max-h-64 overflow-y-auto">
              {candidates.map((reference, index) => (
                <button
                  key={`${reference.label}-${index}`}
                  id={mentionOptionId(reference.label)}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-sm ${index === activeIndex ? "bg-accent" : "hover:bg-accent/60"}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() =>
                    setMentions((prev) => (prev.index === index ? prev : { ...prev, index }))
                  }
                  onClick={() => pickMention(reference, mentions.pos)}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={reference.previewUrl}
                    alt={reference.fileName}
                    className="h-9 w-9 shrink-0 rounded-[2px] border border-border object-cover"
                  />
                  <span className="shrink-0 text-foreground">图{reference.label}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{reference.fileName}</span>
                </button>
              ))}
            </div>
          </div>,
          document.body,
        )
      : null;
  return (
    <div className={className}>
      <div className="mb-2 flex items-baseline gap-2.5">
        <span className="inst-label">提示词</span>
        <span
          data-char-count=""
          className={`inst-mono text-[12px] ${
            value.length > MAX_PROMPT_CHARS * 0.9 ? "text-amber-600" : "text-muted-foreground"
          }`}
        >
          {value.length} / {MAX_PROMPT_CHARS}
        </span>
        {onOptimize ? (
          <button
            type="button"
            onClick={onOptimize}
            disabled={disabled || !value.trim() || optimizeLoading}
            title="用节点上游的对话模型改写提示词（消耗少量额度）"
            className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-[2px] px-1 text-[12px] font-medium text-[color:var(--inst-accent)] transition-colors hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {optimizeLoading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {optimizeLoading ? "优化中…" : "优化提示词"}
          </button>
        ) : null}
      </div>

      <div className="relative">
        <textarea
          ref={textareaRef}
          value={value}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          maxLength={MAX_PROMPT_CHARS}
          placeholder="在此处拖入图片，并写入提示词"
          rows={4}
          disabled={disabled}
          role="combobox"
          aria-label="提示词"
          aria-haspopup="listbox"
          aria-autocomplete="list"
          aria-expanded={mentions.open}
          aria-controls={mentions.open ? mentionListboxId : undefined}
          aria-activedescendant={activeOptionId}
          className="w-full min-h-[100px] resize-none bg-transparent pr-7 text-base leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/60"
        />
        {value ? (
          <button
            type="button"
            aria-label="清空"
            disabled={disabled}
            onClick={() => {
              valueRef.current = "";
              closeMentions();
              onChange("");
            }}
            className="absolute top-0 right-0 inline-flex h-7 w-7 items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground disabled:opacity-40"
          >
            <Eraser className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {mentionList}
    </div>
  );
}
