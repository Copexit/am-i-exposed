"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode, type Ref, type RefObject } from "react";
import { motion, useDragControls } from "motion/react";
import { hapticTick } from "@/lib/platform";

const PHONE = "(max-width: 639px)";
const subscribe = (cb: () => void) => {
  const mq = window.matchMedia(PHONE);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
};

type Props = Omit<ComponentProps<typeof motion.div>, "children" | "drag"> & {
  /** Drag down past the threshold calls this (after the slide-out); absent: not draggable */
  onDismiss?: () => void;
  /** Rendered in the grab area under the handle (title row): dragging it moves the sheet */
  header?: ReactNode;
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
  /** Filled with a function that plays the close animation, then calls onDismiss (buttons, Escape, Back) */
  closeRef?: RefObject<(() => void) | null>;
};

/**
 * Dialog panel that is a bottom sheet on phones: slides up on open, follows a
 * drag on its handle or header, and closes when pulled down far or fast
 * enough (springs back otherwise); closeRef slides it out the same way.
 * Wider screens: a centered dialog that fades in and out.
 */
export function SheetPanel({ onDismiss, header, children, closeRef, className = "", ...rest }: Props) {
  const phone = useSyncExternalStore(subscribe, () => window.matchMedia(PHONE).matches, () => false);
  const controls = useDragControls();
  const [closing, setClosing] = useState(false);
  // A re-render while closed re-runs the exit target and completes again: dismiss once
  const dismissed = useRef(false);
  const draggable = phone && !!onDismiss;
  useEffect(() => {
    if (!closeRef) return;
    closeRef.current = () => setClosing(true);
    return () => {
      closeRef.current = null;
    };
  }, [closeRef]);
  const grab = draggable
    ? { onPointerDown: (e: React.PointerEvent) => controls.start(e), style: { touchAction: "none" as const } }
    : {};

  return (
    <motion.div
      {...rest}
      className={className}
      initial={phone ? { y: "100%" } : { opacity: 0, scale: 0.97 }}
      animate={closing ? (phone ? { y: "100%" } : { opacity: 0, scale: 0.97 }) : phone ? { y: 0 } : { opacity: 1, scale: 1 }}
      transition={{ type: "spring", damping: 34, stiffness: 380, mass: 0.8 }}
      onAnimationComplete={() => {
        if (closing && !dismissed.current) {
          dismissed.current = true;
          onDismiss?.();
        }
      }}
      drag={draggable ? "y" : false}
      dragControls={controls}
      dragListener={false}
      dragConstraints={{ top: 0, bottom: 0 }}
      dragElastic={{ top: 0, bottom: 0.7 }}
      onDragEnd={(_, info) => {
        if (info.offset.y > 120 || info.velocity.y > 600) {
          hapticTick();
          setClosing(true);
        }
      }}
    >
      <div {...grab} className="shrink-0">
        {phone && <div className="mx-auto mt-2 mb-1 h-1 w-10 rounded-full bg-muted/40" aria-hidden="true" />}
        {header}
      </div>
      {children}
    </motion.div>
  );
}

/**
 * A SheetPanel as a modal dialog (Connect a wallet, the connection picture): backdrop
 * (a click on it calls onBackdrop), panel and scrolling body.
 */
export function SheetDialog({ panelRef, titleId, onBackdrop, onDismiss, closeRef, header, children }: {
  panelRef: Ref<HTMLDivElement>; titleId: string; onBackdrop: () => void; onDismiss: () => void;
  closeRef: RefObject<(() => void) | null>; header: ReactNode; children: ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-background/80 backdrop-blur-sm sm:p-4 native-safe-top"
      onClick={(e) => { if (e.target === e.currentTarget) onBackdrop(); }}
    >
      <SheetPanel
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onDismiss={onDismiss}
        closeRef={closeRef}
        header={header}
        className="glass w-full sm:max-w-[560px] max-h-[calc(100svh-24px)] flex flex-col rounded-t-2xl sm:rounded-2xl border border-card-border shadow-lg"
      >
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 sm:px-6 pb-5">{children}</div>
      </SheetPanel>
    </div>
  );
}
