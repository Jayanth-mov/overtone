/**
 * Feedback surfaces: the backend-offline banner, toasts (src/shell/notify.ts)
 * and the upload progress tray.
 */
import { useState } from 'react';
import clsx from 'clsx';
import { CircleAlert, CircleCheck, Info, LoaderCircle, RotateCw, ServerOff, TriangleAlert, Upload, X } from 'lucide-react';
import { useLibrary } from '../state/library';
import { engineStartHint } from './engineHint';
import { formatBytes } from './format';
import { useToasts, type NotifyKind } from './notify';

export function OfflineBanner() {
  const backend = useLibrary((s) => s.backend);
  const error = useLibrary((s) => s.error);
  const [retrying, setRetrying] = useState(false);
  if (backend !== 'offline') return null;
  return (
    <div className="ot-banner" role="alert" data-testid="offline-banner">
      <ServerOff size={15} aria-hidden />
      <div className="ot-banner-text">
        <strong>Can't reach the Overtone backend.</strong>
        <span className="ot-dim">
          {engineStartHint()} Overtone keeps retrying in the background.
        </span>
        {error && (
          <span className="ot-dim" title={error}>
            ({error.length > 80 ? `${error.slice(0, 80)}…` : error})
          </span>
        )}
      </div>
      <button
        type="button"
        className="ot-btn is-small"
        disabled={retrying}
        onClick={async () => {
          setRetrying(true);
          try {
            await useLibrary.getState().retry();
          } finally {
            setRetrying(false);
          }
        }}
      >
        {retrying ? <LoaderCircle size={12} className="ot-spin" /> : <RotateCw size={12} />}
        Retry
      </button>
    </div>
  );
}

const TOAST_ICON: Record<NotifyKind, typeof Info> = {
  info: Info,
  success: CircleCheck,
  warn: TriangleAlert,
  error: CircleAlert,
};

export function Toasts() {
  const toasts = useToasts((s) => s.toasts);
  const dismiss = useToasts((s) => s.dismiss);
  return (
    <div className="ot-toasts" role="region" aria-label="Notifications" aria-live="polite">
      {toasts.map((t) => {
        const Icon = TOAST_ICON[t.kind];
        return (
          <div
            key={t.id}
            className={clsx('ot-toast', `is-${t.kind}`)}
            role={t.kind === 'error' ? 'alert' : 'status'}
            data-testid="toast"
            data-kind={t.kind}
          >
            <Icon size={15} className="ot-toast-icon" aria-hidden />
            <div className="ot-toast-title">{t.title}</div>
            <button
              type="button"
              className="ot-icon-btn ot-toast-close"
              aria-label="Dismiss notification"
              onClick={() => dismiss(t.id)}
            >
              <X size={12} />
            </button>
            {t.message && <div className="ot-toast-message">{t.message}</div>}
            {t.action && (
              <button
                type="button"
                className="ot-btn is-small ot-toast-action"
                onClick={() => {
                  dismiss(t.id);
                  void t.action!.run();
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function UploadTray() {
  const uploads = useLibrary((s) => s.uploads);
  const dismiss = useLibrary((s) => s.dismissUpload);
  const cancel = useLibrary((s) => s.cancelUpload);
  if (uploads.length === 0) return null;
  const active = uploads.filter((u) => !u.error).length;
  const failed = uploads.length - active;
  return (
    <div className="ot-tray" role="status" aria-live="polite" data-testid="upload-tray">
      <div className="ot-tray-head">
        <Upload size={13} aria-hidden />
        <span>
          {active > 0 ? `Importing ${active} file${active === 1 ? '' : 's'}` : `${failed} import${failed === 1 ? '' : 's'} failed`}
        </span>
        {failed > 0 && (
          <button
            type="button"
            className="ot-btn is-small"
            onClick={() => uploads.filter((u) => u.error).forEach((u) => dismiss(u.id))}
          >
            Clear
          </button>
        )}
      </div>
      <div className="ot-tray-list">
        {uploads.map((u) => {
          const pct = Math.round(u.progress * 100);
          const sent = u.progress >= 1;
          return (
            <div key={u.id} className="ot-tray-item" data-testid="upload-item">
              {u.error ? (
                <CircleAlert size={14} className="ot-error-text" aria-hidden />
              ) : (
                <LoaderCircle size={14} className="ot-spin ot-dim" aria-hidden />
              )}
              <span className="ot-tray-name" title={u.name}>
                {u.name}
              </span>
              {u.error ? (
                <button
                  type="button"
                  className="ot-icon-btn ot-tray-x"
                  aria-label={`Dismiss ${u.name}`}
                  onClick={() => dismiss(u.id)}
                >
                  <X size={12} />
                </button>
              ) : (
                <span className="ot-tray-meta">
                  {sent ? 'Processing…' : `${pct}% of ${formatBytes(u.size)}`}
                  {/* Once every byte is sent the server owns the import, so it can no longer be cancelled here. */}
                  {!sent && (
                    <button
                      type="button"
                      className="ot-icon-btn ot-tray-x"
                      title="Cancel this upload"
                      aria-label={`Cancel uploading ${u.name}`}
                      onClick={() => cancel(u.id)}
                    >
                      <X size={12} />
                    </button>
                  )}
                </span>
              )}
              {u.error ? (
                <div className="ot-tray-error">{u.error}</div>
              ) : (
                <div className={clsx('ot-progress', { 'is-indeterminate': sent })}>
                  <span style={{ width: `${pct}%` }} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
