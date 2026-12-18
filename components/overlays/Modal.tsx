"use client";

import * as React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import { useBackLayer } from "@/components/app/BackStackProvider";
import { useBodyScrollLock } from "@/components/ui/scroll-lock";
import { Z_LAYERS } from "@/lib/client/z";
import { cn } from "@/lib/utils";

export type ModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  ariaLabel?: string;
  description?: string;
  children: React.ReactNode;
  placement?: "center" | "left" | "fullscreen";
  className?: string;
  contentClassName?: string;
  hideClose?: boolean;
  zIndex?: number;
};

const PLACEMENT_CLASSES: Record<NonNullable<ModalProps["placement"]>, string> = {
  center:
    "left-1/2 top-1/2 w-[min(calc(100vw-2rem),32rem)] -translate-x-1/2 -translate-y-1/2 rounded-xl border",
  left:
    "inset-y-0 left-0 h-dvh max-h-none w-[min(22rem,100vw)] rounded-r-xl border-r border-t-0 border-b-0 border-l-0",
  fullscreen: "inset-0 h-dvh max-h-none w-screen max-w-none rounded-none border-0",
};

export function Modal({
  open,
  onOpenChange,
  title,
  ariaLabel,
  description,
  children,
  placement = "center",
  className,
  contentClassName,
  hideClose = false,
  zIndex,
}: ModalProps) {
  // Base UI's own scroll lock is disabled below (modal="trap-focus") so the
  // module-level refcounted lock is the single source of truth for body style.
  useBodyScrollLock(open);
  // Android back closes this modal after any layer registered above it.
  useBackLayer(React.useId(), open, () => onOpenChange(false));

  const layer = zIndex ?? Z_LAYERS.modal;
  const nameProps = ariaLabel
    ? ({ "aria-label": ariaLabel, "aria-labelledby": undefined } as const)
    : null;

  return (
    <Dialog.Root open={open} onOpenChange={(nextOpen) => onOpenChange(nextOpen)} modal="trap-focus">
      <Dialog.Portal>
        <Dialog.Backdrop
          data-slot="modal-backdrop"
          className="fixed inset-0 bg-black/50 backdrop-blur-[1px] transition-opacity duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0"
          style={{ zIndex: layer }}
        />
        <Dialog.Popup
          data-slot="modal-popup"
          data-placement={placement}
          role="dialog"
          aria-modal="true"
          {...nameProps}
          className={cn(
            "fixed flex max-h-[calc(100dvh-2rem)] flex-col overflow-y-auto border-border bg-background p-5 text-foreground shadow-2xl outline-none transition-[opacity,transform] duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0",
            PLACEMENT_CLASSES[placement],
            className,
          )}
          style={{ zIndex: layer }}
        >
          <div className="flex items-start justify-between gap-4">
            <Dialog.Title className="text-base font-semibold leading-6 text-foreground">
              {title}
            </Dialog.Title>
            {hideClose ? null : (
              <Dialog.Close
                aria-label="关闭"
                className="-mr-1 -mt-1 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-4" aria-hidden="true" />
              </Dialog.Close>
            )}
          </div>
          {description ? (
            <Dialog.Description className="mt-1 text-sm text-muted-foreground">
              {description}
            </Dialog.Description>
          ) : null}
          <div data-slot="modal-content" className={cn("mt-4 min-h-0", contentClassName)}>
            {children}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
