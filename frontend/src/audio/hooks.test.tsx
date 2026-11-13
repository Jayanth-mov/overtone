/**
 * React bindings: useEngineState must follow both the engine state and the
 * selector (selectors often close over props, e.g. the song a panel shows).
 */
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FakeEngine } from './testing/fakeEngine';

const { fake } = vi.hoisted(() => ({ fake: { engine: null as FakeEngine | null } }));
vi.mock('./engine', async () => {
  const m = await import('./testing/fakeEngine');
  fake.engine = m.createFakeEngine();
  return { engine: fake.engine, createEngine: m.createFakeEngine };
});

import { shallowEqual, useEngineState } from './hooks';

function Duration(props: { songId: string }) {
  // Same shape as the editor's selector: depends on a prop as well as on the state.
  const d = useEngineState((s) => (s.songId === props.songId ? s.duration : 0));
  return <span data-testid="d">{d}</span>;
}

describe('useEngineState', () => {
  it('re-selects when the selector changes even if the engine state did not', async () => {
    await import('./engine');
    act(() => fake.engine!.setState({ songId: 'a', duration: 42 }));
    const { rerender } = render(<Duration songId="a" />);
    expect(screen.getByTestId('d').textContent).toBe('42');
    // Another song is selected; the engine has not changed (yet).
    rerender(<Duration songId="b" />);
    expect(screen.getByTestId('d').textContent).toBe('0');
    rerender(<Duration songId="a" />);
    expect(screen.getByTestId('d').textContent).toBe('42');
  });

  it('follows engine changes and keeps equal object selections stable', async () => {
    await import('./engine');
    act(() => fake.engine!.setState({ songId: 'a', duration: 10, speed: 1 }));
    const seen: unknown[] = [];
    function Pick() {
      const v = useEngineState((s) => ({ d: s.duration }), shallowEqual);
      seen.push(v);
      return <span data-testid="p">{v.d}</span>;
    }
    render(<Pick />);
    act(() => fake.engine!.setState({ speed: 0.8 })); // not selected: same object back
    act(() => fake.engine!.setState({ duration: 11 }));
    expect(screen.getByTestId('p').textContent).toBe('11');
    const tens = seen.filter((v) => (v as { d: number }).d === 10);
    expect(new Set(tens).size).toBe(1);
  });
});
