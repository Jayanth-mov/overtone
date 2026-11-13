/**
 * Menu bar: Overtone · File · Edit · View · Transport · Window · Help.
 * Menus are generated from the command registry (src/shell/menuModel.ts) each
 * time one opens, so enabled/checked states are always current. Click opens;
 * while one is open, hovering a neighbour switches; ←/→ walk the bar.
 */
import { useCallback, useRef, useState } from 'react';
import clsx from 'clsx';
import { getCommands, useCommands } from './commands';
import { resolveMenus, type MenuId } from './menuModel';
import { Menu, firstSelectableIndex, type MenuCloseReason } from './menus/Menu';
import { entriesFromResolved } from './menus/menuStore';
import { OvertoneMark } from './Logo';
import { selectSelectedSong, useLibrary } from '../state/library';
import { useDock } from './dock/dockStore';

export function MenuBar() {
  useCommands(); // re-render when commands are (un)registered
  useDock((s) => s.version); // and when panels open/close (Window menu checkmarks)
  const song = useLibrary(selectSelectedSong);
  const [open, setOpen] = useState<{ id: MenuId; viaKeyboard: boolean } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const buttons = useRef(new Map<MenuId, HTMLButtonElement | null>());

  const menus = resolveMenus(getCommands());
  const orderRef = useRef<MenuId[]>([]);
  orderRef.current = menus.map((m) => m.id);

  const close = useCallback((_reason: MenuCloseReason) => setOpen(null), []);

  const navigate = useCallback((dir: -1 | 1) => {
    setOpen((cur) => {
      if (!cur) return cur;
      const order = orderRef.current;
      const i = order.indexOf(cur.id);
      return { id: order[(i + dir + order.length) % order.length], viaKeyboard: true };
    });
  }, []);

  const current = open ? menus.find((m) => m.id === open.id) : null;
  const entries = current ? entriesFromResolved(current.items) : [];
  const anchor = open ? buttons.current.get(open.id)?.getBoundingClientRect() : null;

  return (
    <div className="ot-menubar" ref={barRef} role="menubar" aria-label="Main menu">
      {menus.map((m) => (
        <button
          key={m.id}
          type="button"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={open?.id === m.id}
          data-menu={m.id}
          ref={(el) => {
            buttons.current.set(m.id, el);
          }}
          className={clsx('ot-menubar-item', { 'is-open': open?.id === m.id, 'is-app': m.id === 'app' })}
          onMouseDown={(e) => {
            e.preventDefault(); // keep focus where it is (editor, field)
            setOpen((cur) => (cur?.id === m.id ? null : { id: m.id, viaKeyboard: false }));
          }}
          onMouseEnter={() => {
            if (open && open.id !== m.id) setOpen({ id: m.id, viaKeyboard: false });
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
              e.preventDefault();
              setOpen({ id: m.id, viaKeyboard: true });
            }
          }}
        >
          {m.id === 'app' && <OvertoneMark size={14} />}
          {m.label}
        </button>
      ))}
      {song && (
        <div className="ot-menubar-title" aria-hidden>
          <span>
            <strong>{song.title}</strong>
            {song.artist ? ` — ${song.artist}` : ''}
          </span>
        </div>
      )}
      {current && anchor && (
        <Menu
          key={current.id}
          items={entries}
          x={anchor.left}
          y={anchor.bottom}
          label={current.label}
          initialIndex={open?.viaKeyboard ? firstSelectableIndex(entries) : -1}
          onClose={close}
          onNavigate={navigate}
          ignoreOutside={(t) => !!barRef.current?.contains(t)}
        />
      )}
    </div>
  );
}
