/** Keyboard shortcuts, generated from the registered commands. */
import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { useUi } from '../../state/ui';
import { commandShortcuts, shortcutKeys, useCommands, type Command } from '../commands';
import { Dialog } from './Dialog';

const ORDER = ['File', 'Edit', 'View', 'Transport', 'Window', 'Help'];

export function groupShortcuts(commands: Command[], filter = ''): [string, Command[]][] {
  const q = filter.trim().toLowerCase();
  const groups = new Map<string, Command[]>();
  for (const c of commands) {
    if (commandShortcuts(c).length === 0) continue;
    if (q && !`${c.title} ${c.category ?? ''}`.toLowerCase().includes(q)) continue;
    const cat = c.category?.trim() || 'Other';
    groups.set(cat, [...(groups.get(cat) ?? []), c]);
  }
  const rank = (cat: string) => {
    const i = ORDER.indexOf(cat);
    return i < 0 ? ORDER.length : i;
  };
  return [...groups.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]));
}

export function ShortcutsDialog() {
  const commands = useCommands();
  const [filter, setFilter] = useState('');
  const groups = useMemo(() => groupShortcuts(commands, filter), [commands, filter]);
  const close = () => useUi.getState().setDialog('shortcuts', false);
  return (
    <Dialog
      title="Keyboard Shortcuts"
      onClose={close}
      width={720}
      testId="shortcuts-dialog"
      footer={
        <>
          <span className="ot-dim" style={{ fontSize: 'var(--ot-font-size-sm)' }}>
            Every command, with or without a shortcut, is also in the command search (⌘K).
          </span>
          <span className="ot-spacer" />
          <button type="button" className="ot-btn is-primary" onClick={close}>
            Close
          </button>
        </>
      }
    >
      <div className="ot-search" style={{ width: '100%', marginBottom: 12 }}>
        <Search size={13} aria-hidden />
        <input
          className="ot-input"
          placeholder="Filter shortcuts"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter shortcuts"
        />
      </div>
      {groups.length === 0 && <div className="ot-dim">No shortcuts match.</div>}
      <div className="ot-shortcuts">
        {groups.map(([category, list]) => (
          <section key={category} className="ot-shortcut-group">
            <h3>{category}</h3>
            {list.map((c) => (
              <div key={c.id} className="ot-shortcut-row" data-command={c.id}>
                <span>{c.title}</span>
                <span className="ot-keys">
                  {commandShortcuts(c).map((s, si) => (
                    <span key={s} className="ot-keys-alt">
                      {si > 0 && <span className="ot-dim"> or </span>}
                      {shortcutKeys(s).map((k, i) => (
                        <kbd key={i} className="ot-kbd">
                          {k}
                        </kbd>
                      ))}
                    </span>
                  ))}
                </span>
              </div>
            ))}
          </section>
        ))}
      </div>
    </Dialog>
  );
}
