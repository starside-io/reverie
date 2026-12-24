import { useState, type ReactNode } from "react";

import { Failure } from "@/app/components/states";
import type { RpcError } from "@/client";
import { Button } from "@/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/ui/dialog";

/**
 * A confirmation that names exactly what it will do (docs/SPEC.md section
 * 20). The action button repeats the thing it acts on, so the last click is
 * never a bare "OK".
 *
 * Roomy on purpose: up to 600px wide with a 1rem margin on each side in a
 * narrow window, more padding, body text a step up from the rest of the UI
 * with a relaxed line height, and taller buttons. It scrolls inside itself
 * when it is taller than the window. Radix keeps the focus inside, closes on
 * Escape, and labels the dialog with its title.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  children,
  action,
  destructive = false,
  pending = false,
  disabled = false,
  error,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
  /** The button's words, naming what it acts on: "Forget LIF/GTH/2026-12-24/001". */
  action: string;
  destructive?: boolean;
  pending?: boolean;
  /** The action cannot run: the dialog says why. */
  disabled?: boolean;
  error?: RpcError | undefined;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto p-6 sm:max-w-[600px] sm:p-7">
        <DialogHeader className="gap-3 pr-8">
          <DialogTitle className="text-lg leading-snug font-semibold">{title}</DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-3 text-[0.9375rem] leading-relaxed">{children}</div>
          </DialogDescription>
        </DialogHeader>
        {error ? <Failure error={error} /> : null}
        <DialogFooter className="-mx-6 -mb-6 gap-3 px-6 py-4 sm:-mx-7 sm:-mb-7 sm:px-7">
          <DialogClose asChild>
            <Button variant="outline" size="lg" className="px-4">
              Cancel
            </Button>
          </DialogClose>
          <Button
            variant={destructive ? "destructive" : "default"}
            size="lg"
            className="px-4"
            disabled={pending || disabled}
            onClick={onConfirm}
          >
            {pending ? "Working..." : action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Open state for one dialog, in one line at the call site. */
export function useDialog(): { open: boolean; setOpen: (open: boolean) => void; show: () => void } {
  const [open, setOpen] = useState(false);
  return { open, setOpen, show: () => setOpen(true) };
}
