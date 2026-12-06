import { describe, expect, it } from 'vitest';
import { computeBatchImportPositions } from '../batchLayout';

describe('computeBatchImportPositions', () => {
  it('returns viewport center for a single item', () => {
    const positions = computeBatchImportPositions(
      [{ nodeId: '1:1', x: 100, y: 200, width: 300, height: 400 }],
      { x: 500, y: 600 }
    );
    expect(positions).toEqual([{ x: 500, y: 600 }]);
  });

  it('preserves exact relative Figma layout centered on Miro viewport when absoluteBoundingBox is present', () => {
    // Two 200x400 frames side-by-side at x=0 and x=300 (100px gap)
    // Overall bbox: x=[0..500] (center 250), y=[0..400] (center 200)
    // Frame 1 center: (100, 200) -> offset (-150, 0)
    // Frame 2 center: (400, 200) -> offset (+150, 0)
    const positions = computeBatchImportPositions(
      [
        { nodeId: '1:1', x: 0, y: 0, width: 200, height: 400 },
        { nodeId: '1:2', x: 300, y: 0, width: 200, height: 400 },
      ],
      { x: 1000, y: 2000 }
    );
    expect(positions).toEqual([
      { x: 850, y: 2000 },
      { x: 1150, y: 2000 },
    ]);
  });

  it('falls back to a centered grid when bounding boxes are missing', () => {
    const positions = computeBatchImportPositions(
      [{ nodeId: '1:1' }, { nodeId: '1:2' }],
      { x: 0, y: 0 },
      80
    );
    // 2 cols, cellW = 600 + 80 = 680 -> startX = -340, positions at -340 and +340
    expect(positions).toEqual([
      { x: -340, y: 0 },
      { x: 340, y: 0 },
    ]);
  });
});
