import type { CalloutTargetBox } from "./callout";

// Shared with the in-page annotator. Keep this module independent of the Playwright runtime.
export const OVERLAY_AVOID_PADDING = 12;
export const OVERLAY_AVOID_SELECTOR
	= [
		"[data-callout-avoid]",
		"button",
		"input",
		"textarea",
		"select",
		"summary",
		"a[href]",
		"[role='button']",
		"[role='link']",
		"[role='textbox']",
		"[role='combobox']",
		"[role='option']",
		"[role='tab']",
		"[role='menuitem']",
		"[contenteditable='']",
		"[contenteditable='true']",
		"[contenteditable]:not([contenteditable='false'])",
	].join(",");

export function overlapArea(first: CalloutTargetBox, second: CalloutTargetBox): number {
	const horizontal = Math.max(0, Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x));
	const vertical = Math.max(0, Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y));
	return horizontal * vertical;
}

export function expandRect(rect: CalloutTargetBox, padding: number): CalloutTargetBox {
	return {
		height: rect.height + (padding * 2),
		width: rect.width + (padding * 2),
		x: rect.x - padding,
		y: rect.y - padding,
	};
}
