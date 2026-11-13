# Shell: the Overtone workspace

The Audition-style chrome around every panel: menu bar, toolbar, dock layout,
status bar, import, toasts, dialogs and the command palette, plus the library
panels (Files, History, Properties, Markers, Selection/View). Spec §7.1–7.2,
§7.4–7.5.

## For other modules

**Commands** (`commands.ts`). Register every user action as a `Command`; menus,
shortcuts, the palette and the Keyboard Shortcuts dialog pick it up.

```ts
import { registerCommands } from '../shell/commands';
const off = registerCommands([
  { id: 'transport.playPause', title: 'Play/Pause', category: 'Transport', shortcut: 'Space', run: () => engine.toggle() },
]);
```

- `category` places the command in a menu (`menuModel.ts`): File, Edit, View,
  Transport, Window, Help map to those menus; Playback/Practice/Loop/Mixer go to
  Transport, Zoom/Editor/Sheet/Interpretation/Lanes go to View, unknown
  categories go to View under a small header. Every command is in the palette.
- Optional fields: `enabled()`, `checked()` (menu checkmark), `keywords`
  (palette synonyms), `repeat: false` (ignore key auto-repeat).
- `runCommandOr(id, fallback)` runs a command when it is registered.
- Global shortcuts are ignored in text fields and while a menu/dialog is open.

**Toasts** (`notify.ts`): `notify({ kind: 'error', title, message, action? })`.
Errors stay until dismissed; others time out.

**Panels** (`../panels/registry.ts`): a panel default-exports a component that
fills its container. It is wrapped in Suspense and an error boundary with a
"Reload panel" button. Bring a panel forward with `useUi.getState().focusPanel(id)`.

- A panel that is a background tab stays mounted (React keeps running) but its
  element is taken off the page, so it measures 0×0 until it is shown. Measure
  with a `ResizeObserver` and redraw when the size becomes non-zero (the Sheet
  does: `RedrawWhenShown` in `panels/sheet/sheetView.ts`). `ALWAYS_RENDERED`
  (`dock/layouts.ts`) can keep a panel laid out but hidden while in the
  background; it is empty, and should stay so: such a panel lives in dockview's
  overlay, which pushed the page itself out of place.
- The page never scrolls: `#root` and `.ot-workspace` are `overflow: clip`
  (nothing can extend the page, and clip boxes cannot be scrolled from script).
- Prefer `scrollIntoViewWithin(container, el)` (`ui.tsx`) to the native
  `scrollIntoView`, which also scrolls dockview's boxes and the page. The dock
  undoes such scrolls (`installScrollGuard`), but a cancelled smooth scroll
  costs frames.

**Shared CSS** (`../theme/controls.css`): `.ot-btn`, `.ot-icon-btn`, `.ot-input`,
`.ot-select` (or `<Select>` from `ui.tsx`), `.ot-seg`, `.ot-table`, `.ot-progress`,
`.ot-kbd`, `.ot-panel`, `.ot-panel-toolbar`, `.ot-empty`, `.ot-kv`, … all from tokens.

## State

- `state/library.ts`: song list (REST + server-sent events), `backend`
  ('connecting' | 'online' | 'offline'), `connected` (live events) and
  `streamOpened`, automatic reconnect with backoff, selection (remembered across
  reloads), uploads (`cancelUpload` while sending), engine loading that is safe
  against rapid re-selection.
  - Score cache: each cached score is tied to the build it came from
    (`scoreStamp(song)`: `has_score` + the score stage's `finished_at`), so a
    song rebuilt while another song was open is refetched when it is opened.
    The score is fetched while the audio decodes.
  - `setOverrides(id, patch)` PATCHes only the changed override fields (the
    backend merges them, so concurrent chord/lyric edits are kept). The PATCH
    rebuilds score.json before it answers; nothing else is requested (a
    `/process` call would queue the song and build the score twice).
- `state/ui.ts`: workspace, focus requests, dialogs, palette, layout resets,
  `requestRename()` (Properties focuses the title, also right after it mounts)
  and preferences (default separation quality and lyrics language for new imports).

At startup App also loads the editor and practice command modules, so their
commands are in the menus, shortcuts and palette even while those panels are closed.

## Layout persistence

One dockview layout per workspace in `localStorage` under
`overtone.layout.v<LAYOUT_VERSION>.<workspace>` (`dock/layouts.ts`). Bump
`LAYOUT_VERSION` when default layouts change. Switching workspaces keeps open
panels mounted (`fromJSON` with `reuseExistingPanels`). Window ▸ Workspace ▸
Reset Layout or the ≡ panel menu restores the defaults.

## Tests

- Unit: `npx vitest run src/shell src/panels/files src/panels/properties src/panels/markers`
  (the library and UI stores are tested in `shell/library.test.ts` and `shell/ui-state.test.ts`)
- E2E (no backend needed; the API and the event stream are mocked):
  `OVERTONE_URL=http://127.0.0.1:5181 npx playwright test e2e/shell-smoke.spec.ts`
  with the app served on that port (`npx vite --port 5181`, or `npx vite preview`
  of a build). `SHELL_SHOTS=<dir>` saves 1600×1000 screenshots;
  `SHELL_CONSOLE=1` prints browser warnings.
- E2E against a real backend (import → pipeline → open → quick fix → export →
  delete): `e2e/shell-real-backend.spec.ts`, skipped unless `SHELL_REAL_BACKEND=1`.
  Its header shows how to run the backend with the fake ML tools on port 5181.
- `shell/testing/fixtures.ts` builds fake songs, scores and system info for the
  unit and mocked e2e tests.

No model weights are used by this module.
