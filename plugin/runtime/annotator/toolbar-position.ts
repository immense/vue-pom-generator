import type { CalloutTargetBox } from "../../../class-generation/callout";
import { expandRect, overlapArea, OVERLAY_AVOID_PADDING, OVERLAY_AVOID_SELECTOR } from "../../../class-generation/overlay-geometry";
import { ANNOTATOR_ROOT_ATTR } from "./styles";

type Size = Pick<CalloutTargetBox, "width" | "height">;

function toolbarObstacles() {
  const obstacles: CalloutTargetBox[] = [];
  for (const element of document.querySelectorAll(OVERLAY_AVOID_SELECTOR)) {
    if (element.closest(`[${ANNOTATOR_ROOT_ATTR}]`)) continue;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= window.innerHeight
      || rect.right <= 0 || rect.left >= window.innerWidth) continue;
    if (element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      obstacles.push(rect);
    }
  }
  return obstacles;
}

export function automaticToolbarPosition(toolbar: HTMLElement) {
  const margin = Number.parseFloat(getComputedStyle(toolbar).getPropertyValue("--vpg-annotator-edge-offset"));
  return placeToolbar(toolbar.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }, margin, toolbarObstacles());
}

/** Sweep upward on each edge, then in the middle. Each obstruction is passed at most once per column. */
export function placeToolbar(toolbar: Size, viewport: Size, margin: number, obstacles: CalloutTargetBox[]) {
  const insetX = Math.min(margin, Math.max(0, (viewport.width - toolbar.width) / 2));
  const insetY = Math.min(margin, Math.max(0, (viewport.height - toolbar.height) / 2));
  const right = Math.max(0, viewport.width - toolbar.width - insetX);
  const bottom = Math.max(0, viewport.height - toolbar.height - insetY);
  const padded = obstacles.map(rect => expandRect(rect, OVERLAY_AVOID_PADDING))
    .sort((a, b) => (b.y + b.height) - (a.y + a.height));
  for (const left of [right, insetX, (right + insetX) / 2]) {
    const box = { width: toolbar.width, height: toolbar.height, x: left, y: bottom };
    for (const rect of padded) {
      if (overlapArea(box, rect)) box.y = rect.y - toolbar.height;
      if (box.y < insetY) break;
    }
    if (box.y >= insetY) return { left, top: box.y };
  }

  // On a crowded page minimize the area occluded, preferring the bottom edge on ties.
  let best = { left: right, top: bottom };
  let leastOverlap = Infinity;
  for (const top of [bottom, insetY]) {
    for (const left of [right, insetX]) {
      const box = { width: toolbar.width, height: toolbar.height, x: left, y: top };
      const score = obstacles.reduce((sum, rect) => sum + overlapArea(box, rect), 0);
      if (score < leastOverlap) {
        best = { left, top };
        leastOverlap = score;
      }
    }
  }
  return best;
}
