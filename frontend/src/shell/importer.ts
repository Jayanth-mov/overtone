/**
 * Importing audio files: the file picker (⌘I, toolbar, Files panel) and the
 * window-wide drag-and-drop both end up in `importFiles`, which filters
 * unsupported files, applies the user's default analysis preferences and
 * hands the rest to the library for upload.
 */
import { useLibrary } from '../state/library';
import { useUi } from '../state/ui';
import { engineStartHint } from './engineHint';
import { notify } from './notify';

/** Extensions the pipeline ingests (spec §1.2), plus common aliases. */
export const ACCEPTED_EXTENSIONS = ['mp3', 'wav', 'wave', 'flac', 'm4a', 'aiff', 'aif', 'ogg', 'oga'] as const;
export const ACCEPT_ATTRIBUTE = ACCEPTED_EXTENSIONS.map((e) => `.${e}`).join(',');
export const ACCEPTED_LABEL = 'mp3 · wav · flac · m4a · aiff · ogg';

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function isAcceptedFile(file: Pick<File, 'name'>): boolean {
  return (ACCEPTED_EXTENSIONS as readonly string[]).includes(fileExtension(file.name));
}

/** Split files into importable and rejected. */
export function partitionFiles<T extends Pick<File, 'name'>>(files: T[]): { accepted: T[]; rejected: T[] } {
  const accepted: T[] = [];
  const rejected: T[] = [];
  for (const f of files) (isAcceptedFile(f) ? accepted : rejected).push(f);
  return { accepted, rejected };
}

export function importFiles(files: File[]): void {
  const { accepted, rejected } = partitionFiles(files);
  if (rejected.length > 0) {
    notify({
      kind: 'warn',
      title: rejected.length === 1 ? `Can't import “${rejected[0].name}”` : `Can't import ${rejected.length} files`,
      message: `Overtone imports audio files: ${ACCEPTED_LABEL}.`,
    });
  }
  if (accepted.length === 0) return;
  if (useLibrary.getState().backend === 'offline') {
    notify({
      kind: 'error',
      title: 'The Overtone backend is offline',
      message: `${engineStartHint()} Then import again.`,
    });
    return;
  }
  const { quality, language } = useUi.getState().prefs;
  void useLibrary.getState().upload(accepted, { quality, language });
}

let input: HTMLInputElement | null = null;

/** Open the system file picker. Must be called from a user gesture (click, keypress). */
export function openImportDialog(): void {
  if (typeof document === 'undefined') return;
  if (!input) {
    input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = ACCEPT_ATTRIBUTE;
    input.hidden = true;
    input.setAttribute('data-testid', 'import-input');
    input.addEventListener('change', () => {
      const files = Array.from(input?.files ?? []);
      if (input) input.value = '';
      importFiles(files);
    });
    document.body.appendChild(input);
  }
  input.click();
}
