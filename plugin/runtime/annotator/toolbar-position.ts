import type { CalloutTargetBox } from "../../../class-generation/callout";
import { expandRect, overlapArea, OVERLAY_AVOID_PADDING, OVERLAY_AVOID_SELECTOR } from "../../../class-generation/overlay-geometry";
import { ANNOTATOR_ROOT_ATTR } from "./styles";

type Size = Pick<CalloutTargetBox, "width" | "height">;

export function measureToolbarPosition(toolbar: HTMLElement, apply: (position: ReturnType<typeof placeToolbar>) => void) {
  const position = (obstacles: CalloutTargetBox[]) => {
    if (!toolbar.isConnected) return;
    const margin = Number.parseFloat(getComputedStyle(toolbar).getPropertyValue("--vpg-annotator-edge-offset"));
    apply(placeToolbar(toolbar.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }, margin, obstacles));
  };
  const controls = Array.from(document.querySelectorAll(OVERLAY_AVOID_SELECTOR))
    .filter(element => !element.closest(`[${ANNOTATOR_ROOT_ATTR}]`) && element.getClientRects().length > 0);
  if (!controls.length) {
    position([]);
    return;
  }

  // The first batch includes every observed control, clipped by the viewport and its scroll containers.
  const observer = new IntersectionObserver((entries) => {
    observer.disconnect();
    const obstacles: CalloutTargetBox[] = [];
    for (const { intersectionRect, target } of entries) {
      if (!intersectionRect.width || !intersectionRect.height) continue;
      if (target.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        obstacles.push(intersectionRect);
      }
    }
    position(obstacles);
  });
  for (const element of controls) observer.observe(element);
  return () => {
    // Discard queued measurements when a newer scan or a drag supersedes this one.
    observer.takeRecords();
    observer.disconnect();
  };
}

/** Sweep upward on each edge, then in the middle. Each obstruction is passed at most once per column. */
export function placeToolbar(toolbar: Size, viewport: Size, margin: number, obstacles: CalloutTargetBox[]) {
  if (!Number.isFinite(margin) || margin < 0) {
    throw new Error("[vue-pom-generator] --vpg-annotator-edge-offset must be a finite, non-negative pixel value.");
  }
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

  // Minimize actual coverage first, then encroachment on the clearance around controls.
  let best = { left: right, top: bottom };
  let leastOverlap = Infinity;
  let leastPaddedOverlap = Infinity;
  for (const top of [bottom, insetY]) {
    for (const left of [right, insetX]) {
      const box = { width: toolbar.width, height: toolbar.height, x: left, y: top };
      const score = obstacles.reduce((sum, rect) => sum + overlapArea(box, rect), 0);
      const paddedScore = padded.reduce((sum, rect) => sum + overlapArea(box, rect), 0);
      if (score < leastOverlap || (score === leastOverlap && paddedScore < leastPaddedOverlap)) {
        best = { left, top };
        leastOverlap = score;
        leastPaddedOverlap = paddedScore;
      }
    }
  }
  return best;
}
