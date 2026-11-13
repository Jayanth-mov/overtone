/**
 * Promise-based confirmation dialog: `if (await confirm({...})) doIt()`.
 * Rendered by ConfirmDialog in the shell; one request at a time (a new request
 * cancels the previous one).
 */
import { create } from 'zustand';

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Style the confirm button as destructive. */
  danger?: boolean;
}

interface ConfirmState {
  request: (ConfirmOptions & { resolve(ok: boolean): void }) | null;
}

export const useConfirm = create<ConfirmState>(() => ({ request: null }));

export function confirm(opts: ConfirmOptions): Promise<boolean> {
  useConfirm.getState().request?.resolve(false);
  return new Promise((resolve) => {
    useConfirm.setState({
      request: {
        ...opts,
        resolve: (ok) => {
          useConfirm.setState({ request: null });
          resolve(ok);
        },
      },
    });
  });
}
