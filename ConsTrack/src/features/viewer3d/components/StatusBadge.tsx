import type { StructuralElement } from "../../../app/data/types";
import { isFlagged } from "../elementInfo";

export function StatusBadge({ element }: { element: StructuralElement }) {
  let text = "Not reviewed";
  let style = "surface-2 border border-app";
  if (element.status === "declined") {
    text = "Declined";
    style = "bg-zinc-500 text-white";
  } else if (element.status === "confirmed") {
    text = element.label === element.detectedLabel ? "Confirmed" : "Relabeled";
    style = "bg-green-700 text-white";
  } else if (isFlagged(element)) {
    text = "Needs review";
    style = "bg-amber-400 text-zinc-900";
  }
  return <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${style}`}>{text}</span>;
}
