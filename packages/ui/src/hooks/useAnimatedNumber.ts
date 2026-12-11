import { useEffect, useRef, useState } from 'react';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Smoothly interpolates numeric instrument readouts using requestAnimationFrame
 * with cubic-out easing, while respecting `prefers-reduced-motion`.
 */
export function useAnimatedNumber(target: number, durationMs = 420): number {
  const safeTarget = Number.isFinite(target) ? target : 0;
  const [display, setDisplay] = useState<number>(safeTarget);
  const currentRef = useRef<number>(safeTarget);

  useEffect(() => {
    const from = currentRef.current;
    const delta = safeTarget - from;

    if (Math.abs(delta) < 0.01 || prefersReducedMotion() || durationMs <= 0) {
      currentRef.current = safeTarget;
      setDisplay(safeTarget);
      return;
    }

    let frameId = 0;
    const startTime = performance.now();

    const tick = (now: number) => {
      const elapsed = now - startTime;
      const t = Math.max(0, Math.min(1, elapsed / durationMs));
      // Cubic-out easing for weighted analog-digital instrument feel
      const eased = 1 - Math.pow(1 - t, 3);
      const next = from + delta * eased;
      currentRef.current = next;
      setDisplay(next);

      if (t < 1) {
        frameId = window.requestAnimationFrame(tick);
      } else {
        currentRef.current = safeTarget;
        setDisplay(safeTarget);
      }
    };

    frameId = window.requestAnimationFrame(tick);
    return () => {
      if (frameId) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [safeTarget, durationMs]);

  return display;
}
