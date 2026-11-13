/** Renders the single context menu requested through openContextMenu(). */
import { Menu } from './Menu';
import { closeContextMenu, useContextMenu } from './menuStore';

export function MenuLayer() {
  const menu = useContextMenu((s) => s.menu);
  if (!menu) return null;
  return (
    <Menu
      key={menu.id}
      items={menu.items}
      x={menu.x}
      y={menu.y}
      label={menu.label}
      onClose={() => closeContextMenu()}
    />
  );
}
