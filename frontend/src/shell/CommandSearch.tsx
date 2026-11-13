/**
 * Toolbar search box that is also the command palette: focusing it (or ⌘K)
 * opens a dropdown of commands with fuzzy matching; ↑/↓ choose, Enter runs,
 * Esc closes. With an empty query it lists recently used commands first and
 * then everything by category.
 */
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { Check, Search } from 'lucide-react';
import {
  formatShortcut,
  getRecentCommandIds,
  isCommandChecked,
  isCommandEnabled,
  recordCommandUse,
  runCommand,
  shortcutKeys,
  useCommands,
  type Command,
} from './commands';
import { rankItems, type SearchMatch } from './fuzzy';
import { scrollIntoViewWithin } from './ui';
import { useUi } from '../state/ui';

const CATEGORY_ORDER = ['File', 'Edit', 'View', 'Transport', 'Window', 'Help'];
const MAX_RESULTS = 60;
/** How many recently used commands head the list when the search is empty. */
const RECENT_SHOWN = 6;

interface Row {
  cmd: Command;
  match: SearchMatch;
  group?: string;
}

function categoryRank(c: Command): number {
  const i = CATEGORY_ORDER.indexOf(c.category ?? '');
  return i < 0 ? CATEGORY_ORDER.length : i;
}

/** Build the list shown for a query. Exported for tests. */
export function paletteRows(query: string, commands: Command[], recentIds: string[]): Row[] {
  const visible = commands.filter((c) => c.id !== 'shell.palette');
  if (query.trim() === '') {
    const recent = recentIds
      .map((id) => visible.find((c) => c.id === id))
      .filter((c): c is Command => !!c)
      .slice(0, RECENT_SHOWN);
    // Everything not listed under "Recently used" appears in its category (also
    // older recently used commands beyond the first few).
    const shown = new Set(recent.map((c) => c.id));
    const rest = visible
      .filter((c) => !shown.has(c.id))
      .sort((a, b) => categoryRank(a) - categoryRank(b) || (a.category ?? '').localeCompare(b.category ?? ''));
    const rows: Row[] = recent.map((cmd, i) => ({
      cmd,
      match: { score: 0, titleIndices: [] },
      group: i === 0 ? 'Recently used' : undefined,
    }));
    let lastCategory = '';
    for (const cmd of rest) {
      const cat = cmd.category ?? 'Other';
      rows.push({ cmd, match: { score: 0, titleIndices: [] }, group: cat !== lastCategory ? cat : undefined });
      lastCategory = cat;
    }
    return rows.slice(0, MAX_RESULTS * 2);
  }
  return rankItems(
    query,
    visible,
    (c) => ({ title: c.title, extra: [c.category ?? '', ...(c.keywords ?? [])] }),
    (c) => recentIds.indexOf(c.id),
  )
    .slice(0, MAX_RESULTS)
    .map(({ item, match }) => ({ cmd: item, match }));
}

function Highlighted({ text, indices }: { text: string; indices: number[] }) {
  if (indices.length === 0) return <>{text}</>;
  const set = new Set(indices);
  const parts: { s: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = set.has(i);
    const last = parts[parts.length - 1];
    if (last && last.hit === hit) last.s += text[i];
    else parts.push({ s: text[i], hit });
  }
  return (
    <>
      {parts.map((p, i) => (p.hit ? <mark key={i}>{p.s}</mark> : <Fragment key={i}>{p.s}</Fragment>))}
    </>
  );
}

export function CommandSearch() {
  const open = useUi((s) => s.paletteOpen);
  const setOpen = useUi((s) => s.setPaletteOpen);
  const commands = useCommands();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<DOMRect | null>(null);

  // Recompute rows when opening (recent list, enabled states) and while typing.
  const rows = useMemo(
    () => (open ? paletteRows(query, commands, getRecentCommandIds()) : []),
    [open, query, commands],
  );

  useEffect(() => {
    if (open) {
      inputRef.current?.focus();
      inputRef.current?.select();
    } else {
      setQuery('');
      if (document.activeElement === inputRef.current) inputRef.current?.blur();
    }
  }, [open]);

  useEffect(() => setActive(0), [query, open]);

  useLayoutEffect(() => {
    if (!open) return;
    const update = () => setRect(boxRef.current?.getBoundingClientRect() ?? null);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (boxRef.current?.contains(t) || listRef.current?.contains(t)) return;
      setOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [open, setOpen]);

  useEffect(() => {
    const list = listRef.current?.querySelector<HTMLElement>(".ot-palette-list") ?? null;
    scrollIntoViewWithin(list, list?.querySelector(`[data-index="${active}"]`));
  }, [active]);

  const run = (cmd: Command) => {
    if (!isCommandEnabled(cmd)) return;
    recordCommandUse(cmd.id);
    setOpen(false);
    inputRef.current?.blur();
    // Run after the palette closes, so commands that open dialogs get focus.
    setTimeout(() => void runCommand(cmd.id), 0);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === 'ArrowDown' || e.key === 'Enter')) {
      setOpen(true);
      e.preventDefault();
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActive((a) => Math.min(rows.length - 1, a + 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActive((a) => Math.max(0, a - 1));
        break;
      case 'PageDown':
        e.preventDefault();
        setActive((a) => Math.min(rows.length - 1, a + 10));
        break;
      case 'PageUp':
        e.preventDefault();
        setActive((a) => Math.max(0, a - 10));
        break;
      case 'Enter': {
        e.preventDefault();
        const row = rows[active];
        if (row) run(row.cmd);
        break;
      }
      case 'Escape':
        e.preventDefault();
        setOpen(false);
        break;
      case 'k':
      case 'K':
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault();
          setOpen(false);
        }
        break;
    }
  };

  const width = 500;
  const left = rect ? Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)) : 0;

  return (
    <div ref={boxRef} className={clsx('ot-cmdsearch', { 'is-open': open })}>
      <Search size={13} aria-hidden />
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls="ot-palette-list"
        aria-autocomplete="list"
        aria-activedescendant={open && rows[active] ? `ot-cmd-${active}` : undefined}
        aria-label="Search commands"
        placeholder={`Search commands  ${formatShortcut('Mod+K')}`}
        value={query}
        spellCheck={false}
        autoComplete="off"
        onFocus={() => setOpen(true)}
        // Palette rows never take focus (mousedown is prevented), so a blur means
        // the user tabbed or clicked away.
        onBlur={() => setOpen(false)}
        onChange={(e) => {
          setQuery(e.target.value);
          if (!open) setOpen(true);
        }}
        onKeyDown={onKeyDown}
      />
      {open &&
        rect &&
        createPortal(
          <div
            ref={listRef}
            className="ot-palette"
            style={{ left, top: rect.bottom + 4, width }}
            onMouseDown={(e) => e.preventDefault() /* keep focus in the input */}
          >
            <div className="ot-palette-list" id="ot-palette-list" role="listbox" aria-label="Commands">
              {rows.length === 0 && <div className="ot-palette-empty">No commands match “{query}”.</div>}
              {rows.map((row, i) => {
                const enabled = isCommandEnabled(row.cmd);
                const checked = row.cmd.checked ? isCommandChecked(row.cmd) : false;
                return (
                  <Fragment key={row.cmd.id}>
                    {row.group && <div className="ot-palette-group">{row.group}</div>}
                    <div
                      id={`ot-cmd-${i}`}
                      data-index={i}
                      data-command={row.cmd.id}
                      role="option"
                      aria-selected={i === active}
                      aria-disabled={!enabled || undefined}
                      className={clsx('ot-palette-item', { 'is-active': i === active, 'is-disabled': !enabled })}
                      onMouseMove={() => setActive(i)}
                      onClick={() => run(row.cmd)}
                    >
                      <span className="ot-palette-check">{checked && <Check size={12} strokeWidth={2.5} />}</span>
                      <span className="ot-palette-title">
                        <Highlighted text={row.cmd.title} indices={row.match.titleIndices} />
                      </span>
                      <span className="ot-palette-cat">{query ? row.cmd.category : ''}</span>
                      <span className="ot-palette-keys">
                        {shortcutKeys(row.cmd.shortcut).map((k, ki) => (
                          <kbd key={ki} className="ot-kbd">
                            {k}
                          </kbd>
                        ))}
                      </span>
                    </div>
                  </Fragment>
                );
              })}
            </div>
            <div className="ot-palette-footer">
              <span>
                <kbd className="ot-kbd">↑</kbd>
                <kbd className="ot-kbd">↓</kbd> choose
              </span>
              <span>
                <kbd className="ot-kbd">↩</kbd> run
              </span>
              <span>
                <kbd className="ot-kbd">Esc</kbd> close
              </span>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
