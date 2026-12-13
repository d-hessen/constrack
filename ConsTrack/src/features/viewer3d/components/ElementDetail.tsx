import type { ElementReview, StructuralElement } from "../../../app/data/types";
import { Button } from "../../../components/ui/Button";
import { KNOWN_LABELS, LABEL_COLORS, LABEL_NAMES, closestMatch, uncertaintyReasons } from "../elementInfo";
import { StatusBadge } from "./StatusBadge";

/** What the system thinks the selected element is, why, and the user's possible answers. */
export function ElementDetail({
  element,
  disabled,
  onReview,
  onClose,
}: {
  element: StructuralElement;
  disabled: boolean;
  onReview: (review: ElementReview) => void;
  onClose: () => void;
}) {
  const isUnknown = element.detectedLabel === "unknown";
  const match = closestMatch(element);
  const reasons = element.needsReview ? uncertaintyReasons(element) : [];

  return (
    <section
      aria-label="Selected element"
      className="rounded-xl border border-app surface-2 p-3 space-y-3"
      style={{ borderLeft: `4px solid ${LABEL_COLORS[element.label]}` }}
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <StatusBadge element={element} />
          <button type="button" aria-label="Close details" className="px-1 text-lg leading-none muted" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="mt-2 font-semibold">
          {isUnknown ? "Not sure what this is" : `${element.confidence.toFixed(1)}% sure this is a ${LABEL_NAMES[element.detectedLabel]}`}
        </div>
        {isUnknown && (
          <div className="text-sm">
            {match ? `Closest match: ${match}` : "It doesn't look like a wall, floor or ceiling."}
          </div>
        )}
        <div className="text-sm muted">
          {element.areaM2.toFixed(1)} m²
          {element.wallThicknessM !== undefined && ` · scanned from both sides, ${Math.round(element.wallThicknessM * 100)} cm thick`}
        </div>
      </div>

      {reasons.length > 0 && (
        <div className="text-sm">
          <div className="font-medium">{element.status === "pending" ? "Why it's uncertain" : "Why it was uncertain"}</div>
          <ul className="list-disc pl-4 muted">
            {reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
      )}

      {element.status === "pending" ? (
        <div className="space-y-2">
          {!isUnknown && (
            <Button disabled={disabled} onClick={() => onReview({ action: "confirm" })}>
              Confirm {LABEL_NAMES[element.detectedLabel].toLowerCase()}
            </Button>
          )}
          <div>
            <div className="mb-1 text-xs muted">{isUnknown ? "It's actually a…" : "No, it's a…"}</div>
            <div className="flex gap-2">
              {KNOWN_LABELS.filter((label) => label !== element.detectedLabel).map((label) => (
                <Button key={label} variant="secondary" disabled={disabled} onClick={() => onReview({ action: "relabel", label })}>
                  {LABEL_NAMES[label]}
                </Button>
              ))}
            </div>
          </div>
          <Button variant="secondary" disabled={disabled} onClick={() => onReview({ action: "decline" })}>
            Decline: not a structural element
          </Button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <div className="text-sm">
            {element.status === "declined" ? (
              "You marked this as not structural."
            ) : (
              <>Your answer: <span className="font-medium">{LABEL_NAMES[element.label]}</span></>
            )}
          </div>
          <div className="shrink-0">
            <Button variant="secondary" disabled={disabled} onClick={() => onReview({ action: "undo" })}>
              Undo
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
