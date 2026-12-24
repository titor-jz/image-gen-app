"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { useBackLayer } from "@/components/app/BackStackProvider";
import { Z_LAYERS } from "@/lib/client/z";
import { cn } from "@/lib/utils";

export type SelectOption<T extends string> = {
  value: T;
  label: string;
  disabled?: boolean;
  title?: string;
};

export type SelectChipProps<T extends string> = {
  label: string;
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (v: T) => void;
  disabled?: boolean;
  title?: string;
  placeholder?: string;
  className?: string;
  id?: string;
};

const ITEM_HEIGHT = 32;
const MAX_HEIGHT = 240;
const GAP = 6;
const MIN_WIDTH = 168;
const VIEWPORT_MARGIN = 8;
const LIST_PADDING = 10;
const TYPEAHEAD_RESET_MS = 500;

type ListPlacement = {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  side: "top" | "bottom";
};

function initialActiveIndex<T extends string>(
  options: readonly SelectOption<T>[],
  value: T,
): number {
  const selected = options.findIndex((option) => option.value === value && !option.disabled);
  if (selected >= 0) return selected;
  return options.findIndex((option) => !option.disabled);
}

export function SelectChip<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  title,
  placeholder,
  className,
  id,
}: SelectChipProps<T>) {
  const instanceId = React.useId();
  const labelId = `${instanceId}-label`;
  const listboxId = `${instanceId}-listbox`;
  const optionId = (index: number) => `${instanceId}-option-${index}`;

  const [listOpen, setListOpen] = React.useState(false);
  const [activeIndex, setActiveIndex] = React.useState(-1);
  const [placement, setPlacement] = React.useState<ListPlacement | null>(null);

  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const listboxRef = React.useRef<HTMLDivElement>(null);
  const typeaheadRef = React.useRef({ query: "", at: 0 });

  // Android back closes an open list before any enclosing Modal.
  useBackLayer(React.useId(), listOpen, () => setListOpen(false));

  const current = options.find((option) => option.value === value);

  const measure = React.useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const listWidth = Math.min(
      Math.max(rect.width, MIN_WIDTH),
      Math.max(0, viewportWidth - VIEWPORT_MARGIN * 2),
    );
    const wantedHeight = Math.min(options.length * ITEM_HEIGHT + LIST_PADDING, MAX_HEIGHT);
    const below = Math.max(0, viewportHeight - rect.bottom - GAP - VIEWPORT_MARGIN);
    const above = Math.max(0, rect.top - GAP - VIEWPORT_MARGIN);
    const opensUp = below < wantedHeight && above > below;
    const available = Math.max(ITEM_HEIGHT, Math.min(wantedHeight, opensUp ? above : below));
    const top = opensUp
      ? Math.max(VIEWPORT_MARGIN, rect.top - GAP - available)
      : Math.max(
          VIEWPORT_MARGIN,
          Math.min(viewportHeight - VIEWPORT_MARGIN - available, rect.bottom + GAP),
        );
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.left, viewportWidth - listWidth - VIEWPORT_MARGIN),
    );
    setPlacement({
      left,
      top,
      width: listWidth,
      maxHeight: available,
      side: opensUp ? "top" : "bottom",
    });
  }, [options.length]);

  React.useLayoutEffect(() => {
    if (!listOpen) return;
    measure();
  }, [listOpen, measure]);

  // Reposition on scroll/resize, coalesced into one animation frame per burst.
  React.useEffect(() => {
    if (!listOpen) return;
    let frame: number | null = null;
    const scheduleMeasure = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    };
    window.addEventListener("scroll", scheduleMeasure, true);
    window.addEventListener("resize", scheduleMeasure);
    return () => {
      window.removeEventListener("scroll", scheduleMeasure, true);
      window.removeEventListener("resize", scheduleMeasure);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [listOpen, measure]);

  // pointerdown capture makes outside clicks close the list before anything
  // else can react to them. The trigger and the portalled listbox are exempt.
  React.useEffect(() => {
    if (!listOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (listboxRef.current?.contains(target)) return;
      setListOpen(false);
      setActiveIndex(-1);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [listOpen]);

  function openList() {
    typeaheadRef.current = { query: "", at: 0 };
    setActiveIndex(initialActiveIndex(options, value));
    setListOpen(true);
  }

  function closeList() {
    setListOpen(false);
    setActiveIndex(-1);
  }

  function commitIndex(index: number) {
    const option = options[index];
    if (!option || option.disabled) return;
    onChange(option.value);
    setListOpen(false);
    setActiveIndex(-1);
    triggerRef.current?.focus();
  }

  function moveHighlight(direction: 1 | -1) {
    const total = options.length;
    if (total === 0) return;
    let index = activeIndex;
    for (let tries = 0; tries < total; tries += 1) {
      index =
        index < 0
          ? direction === 1
            ? 0
            : total - 1
          : (index + direction + total) % total;
      if (!options[index]?.disabled) {
        setActiveIndex(index);
        return;
      }
    }
  }

  function highlightEdge(edge: "first" | "last") {
    if (edge === "first") {
      for (let index = 0; index < options.length; index += 1) {
        if (!options[index]?.disabled) {
          setActiveIndex(index);
          return;
        }
      }
      return;
    }
    for (let index = options.length - 1; index >= 0; index -= 1) {
      if (!options[index]?.disabled) {
        setActiveIndex(index);
        return;
      }
    }
  }

  function handleTypeahead(character: string) {
    const now = Date.now();
    const state = typeaheadRef.current;
    state.query = now - state.at > TYPEAHEAD_RESET_MS ? character : state.query + character;
    state.at = now;
    const query = state.query.toLowerCase();
    const total = options.length;
    if (!query || total === 0) return;

    const fallback = initialActiveIndex(options, value);
    const start = listOpen && activeIndex >= 0 ? activeIndex : fallback < 0 ? -1 : fallback - 1;
    for (let offset = 1; offset <= total; offset += 1) {
      const index = (start + offset + total) % total;
      const option = options[index];
      if (option && !option.disabled && option.label.toLowerCase().startsWith(query)) {
        setActiveIndex(index);
        if (!listOpen) setListOpen(true);
        return;
      }
    }
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    const { key } = event;
    const plainCharacter = key.length === 1 && key !== " " && !event.altKey && !event.ctrlKey && !event.metaKey;

    if (!listOpen) {
      if (key === "ArrowDown" || key === "ArrowUp" || key === "Enter" || key === " " || key === "Spacebar") {
        event.preventDefault();
        openList();
        return;
      }
      if (plainCharacter) handleTypeahead(key);
      return;
    }

    if (key === "ArrowDown" || key === "ArrowUp") {
      event.preventDefault();
      moveHighlight(key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (key === "Home" || key === "End") {
      event.preventDefault();
      highlightEdge(key === "Home" ? "first" : "last");
      return;
    }
    if (key === "Enter" || key === " " || key === "Spacebar") {
      event.preventDefault();
      commitIndex(activeIndex);
      return;
    }
    if (key === "Escape") {
      event.preventDefault();
      // Do not let an enclosing dialog treat this Escape as its own dismiss.
      event.stopPropagation();
      closeList();
      return;
    }
    if (key === "Tab") {
      closeList();
      return;
    }
    if (plainCharacter) {
      event.preventDefault();
      handleTypeahead(key);
    }
  }

  function handleTriggerClick() {
    if (disabled) return;
    if (listOpen) {
      closeList();
      return;
    }
    openList();
  }

  const activeOptionId =
    listOpen && activeIndex >= 0 && activeIndex < options.length ? optionId(activeIndex) : undefined;

  return (
    <div className={cn("inline-flex flex-col gap-1 text-xs", className)} data-slot="select-chip">
      <span id={labelId} className="font-medium leading-none text-muted-foreground">
        {label}
      </span>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={listOpen}
        aria-controls={listboxId}
        aria-labelledby={labelId}
        aria-activedescendant={activeOptionId}
        aria-disabled={disabled || undefined}
        disabled={disabled}
        title={title}
        onClick={handleTriggerClick}
        onKeyDown={handleKeyDown}
        className={cn(
          "flex min-w-0 items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
          listOpen && "border-ring",
        )}
      >
        <span className="truncate">{current?.label ?? placeholder ?? "请选择"}</span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
            listOpen && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>
      {listOpen
        ? createPortal(
            <div
              ref={listboxRef}
              id={listboxId}
              role="listbox"
              aria-labelledby={labelId}
              tabIndex={-1}
              data-slot="select-chip-listbox"
              data-side={placement?.side ?? "bottom"}
              className="fixed overflow-y-auto overscroll-contain rounded-md border border-border bg-popover py-1 text-sm text-foreground shadow-xl"
              style={{
                zIndex: Z_LAYERS.popover,
                left: placement?.left ?? 0,
                top: placement?.top ?? 0,
                width: placement?.width,
                maxHeight: placement?.maxHeight,
                visibility: placement ? "visible" : "hidden",
              }}
            >
              {options.map((option, index) => {
                const selected = option.value === value;
                const active = listOpen && index === activeIndex;
                return (
                  <div
                    key={`${option.value}-${index}`}
                    id={optionId(index)}
                    role="option"
                    aria-selected={selected}
                    aria-disabled={option.disabled ?? false}
                    title={option.title}
                    data-active={active ? "true" : "false"}
                    data-disabled={option.disabled ? "true" : "false"}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseMove={() => {
                      if (!option.disabled && index !== activeIndex) setActiveIndex(index);
                    }}
                    onClick={() => {
                      if (option.disabled) return;
                      commitIndex(index);
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 transition-colors",
                      "data-[active=true]:bg-muted",
                      selected ? "text-primary" : "text-foreground",
                      option.disabled && "cursor-not-allowed opacity-50",
                    )}
                  >
                    <span className="flex-1 truncate text-left whitespace-nowrap">{option.label}</span>
                    {selected ? (
                      <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                    ) : null}
                  </div>
                );
              })}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
