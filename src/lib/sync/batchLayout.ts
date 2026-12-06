export interface BatchLayoutItem {
  nodeId: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface Point2D {
  x: number;
  y: number;
}

const DEFAULT_WIDTH = 600;
const DEFAULT_HEIGHT = 400;
const DEFAULT_GAP = 80;
const GRID_COLUMNS = 4;

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Computes Miro canvas center coordinates for a batch of Figma frames.
 * - When all frames carry Figma page-space `absoluteBoundingBox` geometry
 *   (`x`, `y`, `width`, `height`), preserves their exact relative layout
 *   centered on `viewportCenter`.
 * - Otherwise falls back to a clean left-to-right grid centered on `viewportCenter`.
 */
export function computeBatchImportPositions(
  items: readonly BatchLayoutItem[],
  viewportCenter: Point2D,
  gap: number = DEFAULT_GAP
): Point2D[] {
  if (items.length === 0) return [];
  if (items.length === 1) return [{ x: viewportCenter.x, y: viewportCenter.y }];

  const hasAllBounds = items.every(
    (item) =>
      isFiniteNum(item.x) &&
      isFiniteNum(item.y) &&
      isFiniteNum(item.width) &&
      item.width > 0 &&
      isFiniteNum(item.height) &&
      item.height > 0
  );

  if (hasAllBounds) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const item of items) {
      const x = item.x as number;
      const y = item.y as number;
      const w = item.width as number;
      const h = item.height as number;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + w > maxX) maxX = x + w;
      if (y + h > maxY) maxY = y + h;
    }

    const bboxCenterX = (minX + maxX) / 2;
    const bboxCenterY = (minY + maxY) / 2;

    return items.map((item) => {
      const itemCenterX = (item.x as number) + (item.width as number) / 2;
      const itemCenterY = (item.y as number) + (item.height as number) / 2;
      return {
        x: Math.round(viewportCenter.x + (itemCenterX - bboxCenterX)),
        y: Math.round(viewportCenter.y + (itemCenterY - bboxCenterY)),
      };
    });
  }

  // Fallback grid layout when absoluteBoundingBox is unavailable
  const cols = Math.min(GRID_COLUMNS, items.length);
  const cellW = DEFAULT_WIDTH + gap;
  const cellH = DEFAULT_HEIGHT + gap;
  const rows = Math.ceil(items.length / cols);
  const totalW = (cols - 1) * cellW;
  const totalH = (rows - 1) * cellH;
  const startX = viewportCenter.x - totalW / 2;
  const startY = viewportCenter.y - totalH / 2;

  return items.map((_, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    return {
      x: Math.round(startX + col * cellW),
      y: Math.round(startY + row * cellH),
    };
  });
}
