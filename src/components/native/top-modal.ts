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
