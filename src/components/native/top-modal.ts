import { useEffect, useRef, type RefObject } from "react";
import { useFocusTrap } from "@/hooks/useFocusTrap";

/**
 * The dialog on top: highest z-index (its own, else its overlay parent's), the last in
 * the document on a tie. Several app dialogs listen for Escape on the document
 * (where React also listens, so stopPropagation cannot separate them): each
 * acts only when it is this one, and Android Back sends Escape to it.
 */
export function topModal(): HTMLElement | null {
  let top: HTMLElement | null = null;
  let topZ = -Infinity;
  for (const el of document.querySelectorAll<HTMLElement>('[aria-modal="true"]')) {
    const own = Number.parseInt(getComputedStyle(el).zIndex, 10);
    const z = Number.isNaN(own) && el.parentElement ? Number.parseInt(getComputedStyle(el.parentElement).zIndex, 10) : own;
    const zi = Number.isNaN(z) ? 0 : z;
    if (zi >= topZ) {
      top = el;
      topZ = zi;
    }
  }
  return top;
}

/**
 * App dialog behavior: focus moves into the dialog when it opens (screen readers
 * announce it, Tab starts inside), Tab stays inside, focus returns on close, and
 * Escape (or Android Back) calls `onEscape` when this dialog is the top one.
 * The dialog element needs tabIndex={-1}.
 */
export function useModal(ref: RefObject<HTMLElement | null>, active: boolean, onEscape?: () => void): void {
  useFocusTrap(ref, active);
  const escape = useRef(onEscape);
  useEffect(() => {
    escape.current = onEscape;
  });
  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && escape.current && topModal() === ref.current) escape.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [ref, active]);
}
