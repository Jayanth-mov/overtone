/**
 * Toast notifications. Any module may call `notify(...)`; the shell renders them
 * (Toasts in src/shell/Feedback.tsx). Errors stay until dismissed; everything else times out.
 */
import { create } from 'zustand';

export type NotifyKind = 'info' | 'success' | 'warn' | 'error';

export interface ToastAction {
  label: string;
  run: () => void | Promise<void>;
}

export interface Toast {
  id: number;
  kind: NotifyKind;
  title: string;
  message?: string;
  /** ms; 0 = stays until dismissed. */
  timeout: number;
  /** Optional button shown on the toast (e.g. "Retry"). Running it dismisses the toast. */
  action?: ToastAction;
}

interface ToastState {
  toasts: Toast[];
  dismiss(id: number): void;
  dismissAll(): void;
}

/** At most this many toasts are visible; older ones are dropped. */
export const MAX_TOASTS = 5;

let nextId = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();

export const useToasts = create<ToastState>((set) => ({
  toasts: [],
  dismiss: (id) => {
    const t = timers.get(id);
    if (t) clearTimeout(t);
    timers.delete(id);
    set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }));
  },
  dismissAll: () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    set({ toasts: [] });
  },
}));

export function notify(t: {
  kind?: NotifyKind;
  title: string;
  message?: string;
  timeout?: number;
  action?: ToastAction;
}): number {
  const kind = t.kind ?? 'info';
  const toast: Toast = {
    id: nextId++,
    kind,
    title: t.title,
    message: t.message,
    timeout: t.timeout ?? (kind === 'error' ? 0 : kind === 'warn' ? 7000 : 4000),
    action: t.action,
  };
  useToasts.setState((s) => {
    // Repeating the exact same message replaces the old toast instead of stacking duplicates.
    const others = s.toasts.filter((x) => !(x.title === toast.title && x.message === toast.message && x.kind === kind));
    const kept = others.slice(-(MAX_TOASTS - 1));
    for (const dropped of s.toasts) {
      if (!kept.includes(dropped)) {
        const timer = timers.get(dropped.id);
        if (timer) clearTimeout(timer);
        timers.delete(dropped.id);
      }
    }
    return { toasts: [...kept, toast] };
  });
  if (toast.timeout > 0) {
    timers.set(
      toast.id,
      setTimeout(() => useToasts.getState().dismiss(toast.id), toast.timeout),
    );
  }
  return toast.id;
}

/** Human-readable message for anything thrown. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
