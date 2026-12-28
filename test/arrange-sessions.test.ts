import assert from 'node:assert/strict';
import test from 'node:test';
import { rowBelow } from '../src/web/arrange-sessions.ts';

// Lays rows out from the top of the list, leaving the dragged row's gap where it sits now.
function layout(heights: number[]) {
  let top = 0;
  const rows = heights.map((height, index) => {
    const bounds = { top, bottom: top += height };
    return {
      index,
      getBoundingClientRect: () => bounds,
      compareDocumentPosition: (other: { index: number }) => other.index > index ? 4 : 2,
    };
  });
  return { rows: rows as unknown as (Element & { index: number })[], end: top };
}

test('a dragged row can take the first and last place, whatever the row heights', () => {
  for (const heights of [[55, 55, 55], [40, 55, 70], [70, 55, 40]]) {
    const { rows, end } = layout(heights);
    rows.forEach((row, index) => {
      const height = heights[index];
      const first = rows.find(item => item !== row);
      assert.equal(rowBelow(row, rows, 0, height), first, `row ${index} of ${heights} to the top`);
      assert.equal(rowBelow(row, rows, end - height, end), null, `row ${index} of ${heights} to the bottom`);
    });
  }
});

test('rows make way when the dragged edge passes their middle, and a resting row stays put', () => {
  const { rows } = layout([50, 50, 50]);
  assert.equal(rowBelow(rows[1], rows, 50, 100), rows[2]);
  assert.equal(rowBelow(rows[1], rows, 26, 76), rows[2]);
  assert.equal(rowBelow(rows[1], rows, 24, 74), rows[0]);
  assert.equal(rowBelow(rows[1], rows, 74, 124), rows[2]);
  assert.equal(rowBelow(rows[1], rows, 76, 126), null);
});
