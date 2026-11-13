/**
 * Panel tab: the panel title plus Audition's "≡" panel-menu glyph (shown on
 * the visible tab). Right-clicking a tab opens the same panel menu, and
 * double-clicking toggles maximize. Plain DOM: dockview creates many of these
 * (including copies for the tab-overflow dropdown), so no React root per tab.
 */
import type { DockviewIDisposable, ITabRenderer, TabPartInitParameters } from 'dockview';

export const TAB_COMPONENT = 'ot-tab';

export type PanelMenuOpener = (panelId: string, at: { x: number; y: number }) => void;

const SVG_NS = 'http://www.w3.org/2000/svg';

function menuGlyph(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '10');
  svg.setAttribute('height', '8');
  svg.setAttribute('viewBox', '0 0 10 8');
  svg.setAttribute('aria-hidden', 'true');
  for (const y of [0.75, 4, 7.25]) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', '0.5');
    line.setAttribute('x2', '9.5');
    line.setAttribute('y1', String(y));
    line.setAttribute('y2', String(y));
    line.setAttribute('stroke', 'currentColor');
    line.setAttribute('stroke-width', '1.3');
    svg.appendChild(line);
  }
  return svg;
}

export class OvertoneTab implements ITabRenderer {
  readonly element: HTMLElement;
  private readonly titleEl: HTMLSpanElement;
  private readonly menuBtn: HTMLButtonElement;
  private readonly disposables: (DockviewIDisposable | (() => void))[] = [];

  constructor(private readonly openMenu: PanelMenuOpener) {
    this.element = document.createElement('div');
    this.element.className = 'ot-tab';
    this.titleEl = document.createElement('span');
    this.titleEl.className = 'ot-tab-title';
    const badge = document.createElement('span');
    badge.className = 'ot-tab-badge';
    this.menuBtn = document.createElement('button');
    this.menuBtn.type = 'button';
    this.menuBtn.className = 'ot-tab-menu';
    this.menuBtn.tabIndex = -1;
    this.menuBtn.draggable = false;
    this.menuBtn.appendChild(menuGlyph());
    this.element.append(this.titleEl, badge, this.menuBtn);
  }

  init(params: TabPartInitParameters): void {
    this.element.dataset.location = params.tabLocation;
    this.element.dataset.panel = params.api.id;
    this.setTitle(params.title ?? params.api.id);
    this.disposables.push(params.api.onDidTitleChange((e) => this.setTitle(e.title)));

    const stop = (e: Event) => e.stopPropagation();
    const onMenuClick = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const r = this.menuBtn.getBoundingClientRect();
      this.openMenu(params.api.id, { x: r.left, y: r.bottom + 2 });
    };
    const onContext = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      this.openMenu(params.api.id, { x: e.clientX, y: e.clientY });
    };
    const onDblClick = (e: MouseEvent) => {
      if (params.tabLocation !== 'header' || params.api.location.type !== 'grid') return;
      e.preventDefault();
      if (params.api.isMaximized()) params.api.exitMaximized();
      else params.api.maximize();
    };
    // The glyph must not start a tab drag or activate the tab twice.
    this.menuBtn.addEventListener('pointerdown', stop);
    this.menuBtn.addEventListener('mousedown', stop);
    this.menuBtn.addEventListener('click', onMenuClick);
    this.element.addEventListener('contextmenu', onContext);
    this.element.addEventListener('dblclick', onDblClick);
    this.disposables.push(() => {
      this.menuBtn.removeEventListener('pointerdown', stop);
      this.menuBtn.removeEventListener('mousedown', stop);
      this.menuBtn.removeEventListener('click', onMenuClick);
      this.element.removeEventListener('contextmenu', onContext);
      this.element.removeEventListener('dblclick', onDblClick);
    });
  }

  private setTitle(title: string) {
    this.titleEl.textContent = title;
    this.element.title = title;
    this.menuBtn.setAttribute('aria-label', `${title} panel menu`);
  }

  dispose(): void {
    for (const d of this.disposables.splice(0)) {
      if (typeof d === 'function') d();
      else d.dispose();
    }
  }
}
