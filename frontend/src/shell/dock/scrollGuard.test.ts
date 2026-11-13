/** The dock's scroll guard: panels' native scrollIntoView must not slide the dock or the page. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installScrollGuard } from './DockWorkspace';

function build() {
  document.body.innerHTML = `
    <div id="host">
      <div id="shell" style="overflow:hidden">
        <div id="tabs" style="overflow:auto"><div>tab</div></div>
        <div id="group" style="overflow:hidden">
          <div id="panel" class="ot-dock-content" style="overflow:hidden">
            <div id="scroller" style="overflow:auto"><div style="height:2000px"></div></div>
          </div>
        </div>
      </div>
    </div>`;
  const $ = (id: string) => document.getElementById(id)!;
  return { host: $('host'), shell: $('shell'), tabs: $('tabs'), group: $('group'), panel: $('panel'), scroller: $('scroller') };
}

function scroll(el: Element, top: number) {
  el.scrollTop = top;
  el.dispatchEvent(new Event('scroll')); // like the browser: does not bubble
}

let remove: (() => void) | null = null;
afterEach(() => {
  remove?.();
  remove = null;
  document.body.innerHTML = '';
});

describe('installScrollGuard', () => {
  it('puts dockview’s boxes and the panel host back, but leaves panel scrollers and tab strips alone', () => {
    const d = build();
    remove = installScrollGuard(d.host);
    scroll(d.group, 120);
    expect(d.group.scrollTop).toBe(0);
    scroll(d.shell, 40);
    expect(d.shell.scrollTop).toBe(0);
    scroll(d.panel, 30);
    expect(d.panel.scrollTop).toBe(0);
    scroll(d.scroller, 500);
    expect(d.scroller.scrollTop).toBe(500);
    scroll(d.tabs, 10);
    expect(d.tabs.scrollTop).toBe(10);
  });

  it('scrolls the page back to the top', () => {
    const d = build();
    remove = installScrollGuard(d.host);
    const page = document.scrollingElement!;
    const scrollTo = vi.spyOn(page, 'scrollTo');
    page.scrollTop = 300;
    window.dispatchEvent(new Event('scroll'));
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it('stops guarding when removed', () => {
    const d = build();
    installScrollGuard(d.host)();
    scroll(d.group, 120);
    expect(d.group.scrollTop).toBe(120);
  });
});
