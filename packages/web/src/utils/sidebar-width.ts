import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';

/** Resizable left sidebar: width limits, per-device storage and drag handling. */

export const SIDEBAR_DEFAULT_WIDTH = 268;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 520;
/** The sidebar never takes more than this share of the window. */
export const SIDEBAR_MAX_VIEWPORT_SHARE = 0.5;
export const SIDEBAR_WIDTH_STORAGE_KEY = 'localcode.sidebarWidth';
const KEYBOARD_STEP = 16;

/** Keeps a width inside the allowed range for the given window width. */
export function clampSidebarWidth(width: number, viewportWidth?: number): number {
  let max = SIDEBAR_MAX_WIDTH;
  if (viewportWidth && viewportWidth > 0) {
    max = Math.min(max, Math.floor(viewportWidth * SIDEBAR_MAX_VIEWPORT_SHARE));
  }
  max = Math.max(max, SIDEBAR_MIN_WIDTH);
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(max, Math.max(SIDEBAR_MIN_WIDTH, width)));
}

/** Reads a stored width; anything missing or invalid gives the default. */
export function parseStoredSidebarWidth(raw: string | null | undefined): number {
  if (raw == null || raw.trim() === '') return SIDEBAR_DEFAULT_WIDTH;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return SIDEBAR_DEFAULT_WIDTH;
  return clampSidebarWidth(n);
}

function readStored(): number {
  try {
    return parseStoredSidebarWidth(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY));
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

function writeStored(width: number) {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // Storage can be unavailable (private mode, quota); the width just isn't remembered.
  }
}

/**
 * Sidebar width state plus props for the drag handle. The width is kept per
 * device in localStorage, since a good width depends on the screen.
 */
export function useResizableSidebar() {
  const [width, setWidth] = useState<number>(() => clampSidebarWidth(readStored(), window.innerWidth));
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const widthRef = useRef(width);
  widthRef.current = width;

  const commit = useCallback((next: number) => {
    const clamped = clampSidebarWidth(next, window.innerWidth);
    setWidth(clamped);
    writeStored(clamped);
  }, []);

  // Shrinking the window keeps the sidebar within its share of the width.
  useEffect(() => {
    const onResize = () => {
      setWidth((w) => clampSidebarWidth(w, window.innerWidth));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // No text selection and a resize cursor everywhere while dragging.
  useEffect(() => {
    if (!dragging) return;
    document.body.classList.add('sidebar-resizing');
    return () => document.body.classList.remove('sidebar-resizing');
  }, [dragging]);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startWidth: widthRef.current };
    setDragging(true);
  }, []);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const next = drag.current.startWidth + (e.clientX - drag.current.startX);
    setWidth(clampSidebarWidth(next, window.innerWidth));
  }, []);

  const endDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    writeStored(widthRef.current);
  }, []);

  const onDoubleClick = useCallback(() => commit(SIDEBAR_DEFAULT_WIDTH), [commit]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowLeft') commit(widthRef.current - KEYBOARD_STEP);
      else if (e.key === 'ArrowRight') commit(widthRef.current + KEYBOARD_STEP);
      else if (e.key === 'Home') commit(SIDEBAR_MIN_WIDTH);
      else if (e.key === 'End') commit(SIDEBAR_MAX_WIDTH);
      else return;
      e.preventDefault();
    },
    [commit],
  );

  const handleProps = {
    role: 'separator' as const,
    'aria-orientation': 'vertical' as const,
    'aria-label': 'Resize sidebar',
    'aria-valuenow': width,
    'aria-valuemin': SIDEBAR_MIN_WIDTH,
    'aria-valuemax': SIDEBAR_MAX_WIDTH,
    tabIndex: 0,
    title: 'Drag to resize. Double-click to reset.',
    onPointerDown,
    onPointerMove,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onDoubleClick,
    onKeyDown,
  };

  return { width, dragging, handleProps };
}
