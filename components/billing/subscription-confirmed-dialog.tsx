"use client";

import { CheckIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// Tells the owner that they subscribed, and when the card is charged.
export function SubscriptionConfirmedDialog({
  open,
  message,
  onOpenChange,
}: {
  open: boolean;
  message: string;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="justify-items-center gap-6 p-8 text-center">
        <span
          aria-hidden
          className="flex size-20 items-center justify-center rounded-full bg-emerald-500/10 ring-8 ring-emerald-500/5 motion-safe:animate-in motion-safe:duration-500 motion-safe:zoom-in-50"
        >
          <span className="flex size-14 items-center justify-center rounded-full bg-emerald-500 text-white shadow-lg shadow-emerald-500/30">
            <CheckIcon className="size-8" strokeWidth={3} />
          </span>
        </span>
        <DialogHeader className="items-center">
          <DialogTitle className="text-xl font-semibold">Assinatura confirmada!</DialogTitle>
          <DialogDescription>{message}</DialogDescription>
        </DialogHeader>
        <DialogClose render={<Button className="w-full" />}>Entendi</DialogClose>
      </DialogContent>
    </Dialog>
  );
}
