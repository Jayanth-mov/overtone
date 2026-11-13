/**
 * Dropdown / context menu with submenus and full keyboard support
 * (↑ ↓ Home End to move, → ← for submenus and neighbouring menu-bar menus,
 * Enter/Space to run, Esc to close, letters to jump). Menus never take DOM
 * focus, so the editor or a text field keeps it; keys are captured on window
 * while a menu is open and global shortcuts are suspended.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { Check, ChevronRight } from 'lucide-react';
import { formatShortcut, suspendShortcuts } from '../commands';
import type { MenuEntry } from './menuStore';
import { scrollIntoViewWithin } from '../ui';

export type MenuCloseReason = 'run' | 'escape' | 'outside' | 'tab';

interface RootContext {
  activeLevel: number;
  setActiveLevel(level: number): void;
  close(reason: MenuCloseReason): void;
  navigate?: (dir: -1 | 1) => void;
}

const MenuRoot = createContext<RootContext | null>(null);

export interface MenuProps {
  items: MenuEntry[];
  /** Viewport position of the menu's top-left corner (clamped to the viewport). */
  x: number;
  y: number;
  onClose(reason: MenuCloseReason): void;
  /** ←/→ at the top level (the menu bar uses it to switch menus). */
  onNavigate?: (dir: -1 | 1) => void;
  /** Index to highlight initially (keyboard-opened menus); -1 = none. */
  initialIndex?: number;
  label?: string;
  minWidth?: number;
  /** Pointer-downs on these nodes do not close the menu (e.g. the menu-bar button). */
  ignoreOutside?: (target: Node) => boolean;
}

const isSelectable = (it: MenuEntry | undefined) =>
  !!it && (it.type === undefined || it.type === 'item' || it.type === 'submenu') && !it.disabled;

export function Menu(props: MenuProps) {
  const [activeLevel, setActiveLevel] = useState(0);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const ignoreRef = useRef(props.ignoreOutside);
  ignoreRef.current = props.ignoreOutside;

  useEffect(() => suspendShortcuts(), []);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target instanceof Element && target.closest('.ot-menu')) return;
      if (target && ignoreRef.current?.(target)) return;
      onCloseRef.current('outside');
    };
    const onBlur = () => onCloseRef.current('outside');
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('resize', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('resize', onBlur);
    };
  }, []);

  const ctx = useMemo<RootContext>(
    () => ({ activeLevel, setActiveLevel, close: (r) => onCloseRef.current(r), navigate: props.onNavigate }),
    [activeLevel, props.onNavigate],
  );

  return createPortal(
    <MenuRoot.Provider value={ctx}>
      <MenuList
        level={0}
        items={props.items}
        x={props.x}
        y={props.y}
        initialIndex={props.initialIndex ?? -1}
        label={props.label}
        minWidth={props.minWidth}
      />
    </MenuRoot.Provider>,
    document.body,
  );
}

interface MenuListProps {
  level: number;
  items: MenuEntry[];
  x: number;
  y: number;
  parentRect?: DOMRect;
  initialIndex: number;
  label?: string;
  minWidth?: number;
  onCloseSelf?: () => void;
}

function MenuList({ level, items, x, y, parentRect, initialIndex, label, minWidth, onCloseSelf }: MenuListProps) {
  const root = useContext(MenuRoot)!;
  const ref = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLDivElement | null)[]>([]);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight?: number } | null>(null);
  const [active, setActive] = useState(initialIndex);
  const [sub, setSub] = useState<{ index: number; rect: DOMRect; initial: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 4;
    let left = x;
    let top = y;
    if (left + r.width > vw - margin) left = parentRect ? parentRect.left - r.width + 2 : vw - margin - r.width;
    left = Math.max(margin, left);
    let maxHeight: number | undefined;
    if (top + r.height > vh - margin) top = Math.max(margin, vh - margin - r.height);
    if (r.height > vh - 2 * margin) {
      top = margin;
      maxHeight = vh - 2 * margin;
    }
    setPos({ left, top, maxHeight });
  }, [x, y, parentRect]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  useEffect(() => {
    if (active >= 0) scrollIntoViewWithin(ref.current, itemRefs.current[active]);
  }, [active]);

  const openSub = (index: number, viaKeyboard: boolean) => {
    const el = itemRefs.current[index];
    if (!el) return;
    setSub({ index, rect: el.getBoundingClientRect(), initial: viaKeyboard ? firstSelectable(items[index].items ?? []) : -1 });
    if (viaKeyboard) root.setActiveLevel(level + 1);
  };

  const activate = (index: number, viaKeyboard: boolean) => {
    const it = items[index];
    if (!isSelectable(it)) return;
    if (it.type === 'submenu') {
      openSub(index, viaKeyboard);
      return;
    }
    root.close('run');
    // Run after the menu is gone so dialogs/focus changes are not fighting the menu.
    if (it.run) setTimeout(() => void it.run!(), 0);
  };

  const move = (dir: 1 | -1) => {
    const n = items.length;
    if (n === 0) return;
    let i = active < 0 ? (dir === 1 ? -1 : n) : active;
    for (let step = 0; step < n; step++) {
      i = (i + dir + n) % n;
      if (isSelectable(items[i])) {
        setActive(i);
        return;
      }
    }
  };

  useEffect(() => {
    if (root.activeLevel !== level) return;
    const onKey = (e: KeyboardEvent) => {
      let handled = true;
      switch (e.key) {
        case 'ArrowDown':
          move(1);
          break;
        case 'ArrowUp':
          move(-1);
          break;
        case 'Home':
          setActive(firstSelectable(items));
          break;
        case 'End':
          setActive(lastSelectable(items));
          break;
        case 'ArrowRight':
          if (active >= 0 && items[active]?.type === 'submenu' && !items[active].disabled) openSub(active, true);
          else root.navigate?.(1);
          break;
        case 'ArrowLeft':
          if (level > 0) onCloseSelf?.();
          else root.navigate?.(-1);
          break;
        case 'Enter':
        case ' ':
          if (active >= 0) activate(active, true);
          break;
        case 'Escape':
          if (level > 0) onCloseSelf?.();
          else root.close('escape');
          break;
        case 'Tab':
          root.close('tab');
          break;
        default:
          if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
            // Type-ahead: jump to the next item starting with the letter.
            const ch = e.key.toLowerCase();
            const n = items.length;
            for (let step = 1; step <= n; step++) {
              const i = (Math.max(active, -1) + step) % n;
              if (isSelectable(items[i]) && items[i].label?.toLowerCase().startsWith(ch)) {
                setActive(i);
                break;
              }
            }
          } else handled = false;
      }
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  const onItemEnter = (index: number) => {
    root.setActiveLevel(level);
    setActive(index);
    if (timer.current) clearTimeout(timer.current);
    const it = items[index];
    if (it?.type === 'submenu' && !it.disabled) {
      if (sub?.index === index) return;
      timer.current = setTimeout(() => openSub(index, false), 140);
    } else if (sub) {
      timer.current = setTimeout(() => setSub(null), 220);
    }
  };

  return (
    <>
      <div
        ref={ref}
        role="menu"
        aria-label={label}
        className="ot-menu"
        data-level={level}
        style={{
          left: pos?.left ?? x,
          top: pos?.top ?? y,
          maxHeight: pos?.maxHeight,
          minWidth,
          visibility: pos ? 'visible' : 'hidden',
        }}
        onContextMenu={(e) => e.preventDefault()}
        onMouseEnter={() => root.setActiveLevel(level)}
      >
        {items.map((it, i) => {
          const type = it.type ?? 'item';
          if (type === 'separator') return <div key={it.key ?? `sep${i}`} className="ot-menu-sep" role="separator" />;
          if (type === 'header')
            return (
              <div key={it.key ?? `hdr${i}`} className="ot-menu-header" role="presentation">
                {it.label}
              </div>
            );
          const isSub = type === 'submenu';
          const checkable = it.checked !== undefined;
          return (
            <div
              key={it.key ?? `${it.label}${i}`}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              role={checkable ? 'menuitemcheckbox' : 'menuitem'}
              aria-checked={checkable ? !!it.checked : undefined}
              aria-disabled={it.disabled || undefined}
              aria-haspopup={isSub ? 'menu' : undefined}
              aria-expanded={isSub ? sub?.index === i : undefined}
              className={clsx('ot-menu-item', {
                'is-active': active === i || sub?.index === i,
                'is-disabled': it.disabled,
                'is-danger': it.danger,
              })}
              onMouseEnter={() => onItemEnter(i)}
              onMouseLeave={() => {
                if (sub?.index !== i) setActive(-1);
              }}
              onClick={(e) => {
                e.stopPropagation();
                activate(i, false);
              }}
            >
              <span className="ot-menu-check">{it.checked ? <Check size={12} strokeWidth={2.5} /> : it.icon}</span>
              <span className="ot-menu-label">{it.label}</span>
              {it.shortcut && <span className="ot-menu-shortcut">{formatShortcut(it.shortcut)}</span>}
              <span className="ot-menu-arrow">{isSub && <ChevronRight size={12} />}</span>
            </div>
          );
        })}
      </div>
      {sub && items[sub.index]?.items && (
        <MenuList
          key={sub.index}
          level={level + 1}
          items={items[sub.index].items!}
          x={sub.rect.right - 2}
          y={sub.rect.top - 4}
          parentRect={sub.rect}
          initialIndex={sub.initial}
          onCloseSelf={() => {
            setSub(null);
            root.setActiveLevel(level);
          }}
        />
      )}
    </>
  );
}

function firstSelectable(items: MenuEntry[]): number {
  return items.findIndex(isSelectable);
}

/** Index of the first item that can be highlighted (for keyboard-opened menus). */
export const firstSelectableIndex = firstSelectable;

function lastSelectable(items: MenuEntry[]): number {
  for (let i = items.length - 1; i >= 0; i--) if (isSelectable(items[i])) return i;
  return -1;
}
