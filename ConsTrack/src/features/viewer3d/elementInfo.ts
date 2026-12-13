// Wording, colours and small calculations shared by the element overlay and the review panel.
import type { ElementLabel, KnownElementLabel, StructuralElement } from "../../app/data/types";

export const LABEL_NAMES: Record<ElementLabel, string> = {
  wall: "Wall",
  floor: "Floor",
  ceiling: "Ceiling",
  unknown: "Unknown",
};

export const LABEL_COLORS: Record<ElementLabel, string> = {
  wall: "#3b82f6",
  floor: "#22c55e",
  ceiling: "#c084fc",
  unknown: "#f43f5e",
};

/** Outline of elements the detector is unsure about. */
export const REVIEW_COLOR = "#fbbf24";
export const DECLINED_COLOR = "#9ca3af";

export const KNOWN_LABELS: KnownElementLabel[] = ["wall", "floor", "ceiling"];

/** Which overlays are shown. */
export type ElementFilters = Record<ElementLabel | "declined", boolean>;

/** Flagged by the detector and still waiting for an answer. */
export function isFlagged(el: StructuralElement): boolean {
  return el.status === "pending" && el.needsReview;
}

/** The structural label with the highest score, also for elements detected as "unknown". */
export function bestGuess(el: StructuralElement): { label: KnownElementLabel; percent: number } {
  const label = KNOWN_LABELS.reduce((a, b) => (el.scores[b] > el.scores[a] ? b : a));
  return { label, percent: el.scores[label] * 100 };
}

/** Below this, the best match of an "unknown" element means nothing and isn't shown. */
const MIN_MATCH_PERCENT = 20;

/** What an "unknown" element resembles most, or null if it doesn't really resemble anything. */
export function closestMatch(el: StructuralElement): string | null {
  const { label, percent } = bestGuess(el);
  return percent >= MIN_MATCH_PERCENT ? `${LABEL_NAMES[label]} (${percent.toFixed(0)}%)` : null;
}

/** The detector's guess as shown in the list. Names the label only where it isn't the one already shown. */
export function guessText(el: StructuralElement): string {
  if (el.detectedLabel === "unknown") {
    const { label, percent } = bestGuess(el);
    return percent >= MIN_MATCH_PERCENT ? `${LABEL_NAMES[label]}? ${percent.toFixed(0)}%` : "no match";
  }
  const was = el.label === el.detectedLabel ? "" : `was ${LABEL_NAMES[el.detectedLabel]} `;
  return `${was}${el.confidence.toFixed(1)}%`;
}

/**
 * Least certain first. Sorts by the best structural guess, not by `confidence`: an
 * element that is "79% unknown" is one of the LEAST certain, not one of the most.
 * Reviewing doesn't change the order, so rows don't jump around while working.
 */
export function leastCertainFirst(elements: StructuralElement[]): StructuralElement[] {
  return [...elements].sort((a, b) => bestGuess(a).percent - bestGuess(b).percent);
}

/** Up to three plain-language reasons for a low score, strongest first. */
export function uncertaintyReasons(el: StructuralElement): string[] {
  const ev = el.evidence;
  const found: [score: number, text: string][] = [];
  const check = (value: number | undefined, below: number, text: string) => {
    if (value !== undefined && value < below) found.push([value, text]);
  };

  if (ev.vertical !== undefined) {
    check(ev.vertical, 0.85, "It isn't quite vertical.");
    check(ev.wallSpan, 0.8, "It doesn't reach from floor to ceiling.");
    check(ev.coverage, 0.6, `Scan points cover only ${Math.round(ev.coverage * 100)}% of its outline (openings, furniture or gaps).`);
  } else {
    check(ev.horizontal, 0.85, "It isn't quite level.");
    const atHeight = Math.max(ev.floorHeight ?? 0, ev.ceilingHeight ?? 0);
    check(atHeight, 0.8, "It's level, but not at the height of the main floor or ceiling.");
    // Nothing should be scanned below a floor or above a ceiling.
    const openSide = bestGuess(el).label === "floor" ? ev.openAbove : ev.openBelow;
    check(openSide, 0.8, "There are scan points on both sides of it, as with a table or shelf.");
  }
  check(ev.size, 0.6, `It's small (${el.areaM2.toFixed(1)} m²).`);
  check(ev.flatness, 0.75, "Its surface is uneven or the scan is noisy there.");

  return found.sort((a, b) => a[0] - b[0]).slice(0, 3).map(([, text]) => text);
}
