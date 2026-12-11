const MAX_ACTIVE_PARTICLES = 36;

const DARK_COLORS = [
  "rgba(56, 189, 248, 0.95)",
  "rgba(125, 211, 252, 0.92)",
  "rgba(224, 242, 254, 0.9)",
];

const DAY_COLORS = [
  "rgba(2, 132, 199, 0.9)",
  "rgba(14, 165, 233, 0.85)",
  "rgba(3, 105, 161, 0.82)",
];

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Returns true only when an editor change represents text insertion (typing,
 * newline, paste, composition, or replacing a selection with new text),
 * excluding deletions such as Backspace, Delete, or Cut.
 */
export function isTextInsertionChange(
  oldVal: string,
  newVal: string,
  inputType?: string
): boolean {
  if (newVal === oldVal) return false;
  if (inputType) {
    return inputType.startsWith("insert");
  }
  return newVal.length > oldVal.length;
}

function removeParticleWithAnimationCancel(node: Element | null): void {
  if (!node) return;
  const animatable = node as Element & { getAnimations?: () => Array<{ cancel: () => void }> };
  if (typeof animatable.getAnimations === "function") {
    for (const anim of animatable.getAnimations()) {
      anim.cancel();
    }
  }
  node.remove();
}

/**
 * Cancels any active Web Animations and removes all particle nodes from the layer.
 */
export function clearCaretParticles(container: HTMLElement | null): void {
  if (!container) return;
  while (container.firstElementChild) {
    removeParticleWithAnimationCancel(container.firstElementChild);
  }
}

/**
 * Spawns a small burst of lightweight DOM particles around the caret position
 * using the Web Animations API, without triggering React re-renders.
 */
export function spawnCaretParticles(
  container: HTMLElement | null,
  x: number,
  y: number,
  isDay: boolean
): void {
  if (!container || prefersReducedMotion()) return;

  // Cap active particles to keep rapid typing smooth
  while (container.childElementCount >= MAX_ACTIVE_PARTICLES && container.firstElementChild) {
    removeParticleWithAnimationCancel(container.firstElementChild);
  }

  const palette = isDay ? DAY_COLORS : DARK_COLORS;
  const count = 3 + Math.floor(Math.random() * 2); // 3-4 particles

  for (let i = 0; i < count; i++) {
    const particle = document.createElement("span");
    const size = 2.5 + Math.random() * 2; // 2.5px - 4.5px
    const angle = Math.random() * Math.PI * 2;
    const distance = 6 + Math.random() * 10;
    const dx = Math.cos(angle) * distance;
    const dy = Math.sin(angle) * distance - 3; // slight upward drift
    const duration = 580 + Math.random() * 240;
    const color = palette[Math.floor(Math.random() * palette.length)];

    particle.style.position = "absolute";
    particle.style.left = `${x}px`;
    particle.style.top = `${y}px`;
    particle.style.width = `${size}px`;
    particle.style.height = `${size}px`;
    particle.style.borderRadius = "9999px";
    particle.style.backgroundColor = color;
    particle.style.pointerEvents = "none";
    particle.style.willChange = "transform, opacity";

    container.appendChild(particle);

    if (typeof particle.animate === "function") {
      const anim = particle.animate(
        [
          { transform: "translate(-50%, -50%) scale(1)", opacity: 1 },
          { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(0.25)`, opacity: 0 },
        ],
        {
          duration,
          easing: "cubic-bezier(0.16, 1, 0.3, 1)",
          fill: "forwards",
        }
      );
      anim.onfinish = () => particle.remove();
      anim.oncancel = () => particle.remove();
    } else {
      setTimeout(() => particle.remove(), duration);
    }
  }
}
