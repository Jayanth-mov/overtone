import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { bestShape } from '../../score/interpret';
import { arrangedPosition, ChordDiagram } from './ChordDiagram';

/** Fret rows the dots sit in (1 = top row of the diagram), from the SVG geometry. */
function dotRows(svg: SVGSVGElement, width: number): number[] {
  const padX = 12;
  const padTop = 16;
  const fy = ((width - padX * 2) / 5) * 1.2;
  return Array.from(svg.querySelectorAll('circle'))
    .filter((c) => c.getAttribute('fill') !== 'none' && c.style.fill !== 'none')
    .map((c) => Math.round((Number(c.getAttribute('cy')) - padTop) / fy + 0.5));
}

describe('ChordDiagram with the arrangement fingering', () => {
  it('converts absolute frets (counted from the capo) to the diagram window', () => {
    // F#m as the arrangement picks it: frets 5 7 6 7 x x (string 1 first), window from fret 5.
    expect(arrangedPosition({ frets: [5, 7, 6, 7, -1, -1], fingers: [1, 4, 2, 3, 0, 0], baseFret: 5, barres: [] })).toEqual({
      frets: [-1, -1, 3, 2, 3, 1],
      fingers: [0, 0, 3, 2, 4, 1],
      baseFret: 5,
      barres: [],
    });
    // Open shapes are unchanged; barres are converted too.
    expect(arrangedPosition({ frets: [2, 3, 4, 4, 2, 2], fingers: [1, 2, 4, 3, 1, 1], baseFret: 1, barres: [2] }).barres).toEqual([2]);
    expect(arrangedPosition({ frets: [3, 3, 4, 5, 5, 3], fingers: [1, 1, 2, 4, 3, 1], baseFret: 3, barres: [3] })).toMatchObject({
      frets: [1, 3, 3, 2, 1, 1],
      barres: [1],
    });
  });

  it('draws every dot of a shape up the neck inside the four-fret grid', () => {
    for (const symbol of ['F#m', 'Bm7', 'C#m7', 'G#m', 'Fm']) {
      const shape = bestShape(symbol)!;
      expect(shape.baseFret, symbol).toBeGreaterThan(1);
      const { container } = render(<ChordDiagram symbol={symbol} fingering={shape} width={84} />);
      const svg = container.querySelector('svg')!;
      const rows = dotRows(svg, 84);
      expect(rows.length, symbol).toBeGreaterThan(0);
      for (const r of rows) {
        expect(r, `${symbol} dot row`).toBeGreaterThanOrEqual(1);
        expect(r, `${symbol} dot row`).toBeLessThanOrEqual(4);
      }
      // The window's first fret is labelled.
      expect(svg.textContent).toContain(String(shape.baseFret));
    }
  });
});
