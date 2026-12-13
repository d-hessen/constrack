// Side panel of the 3D viewer: run detection, work through the elements, see review progress.
import { useEffect, useMemo, useRef } from "react";
import { Button } from "../../../components/ui/Button";
import { ProgressBar } from "../../../components/ui/ProgressBar";
import { LABEL_COLORS, LABEL_NAMES, guessText, leastCertainFirst } from "../elementInfo";
import type { ElementsApi } from "../hooks/useElements";
import { ElementDetail } from "./ElementDetail";
import { StatusBadge } from "./StatusBadge";

export function ElementPanel({
  api,
  selectedId,
  onSelect,
  className = "",
}: {
  api: ElementsApi;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  className?: string;
}) {
  const { elements, detection, loading, detecting, busy, error } = api;
  const sorted = useMemo(() => leastCertainFirst(elements), [elements]);
  const selected = elements.find((el) => el.id === selectedId);

  const total = elements.length;
  const reviewed = elements.filter((el) => el.status !== "pending").length;
  const anyConfirmed = elements.some((el) => el.status === "confirmed");
  const highConfidence = elements.filter((el) => el.status === "pending" && !el.needsReview).length;

  // After a click in the 3D view, bring the matching row into view. Scrolls only the
  // list: scrollIntoView() would also move the whole page on small screens.
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-element-id="${selectedId}"]`);
    if (!list || !row) return;
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
    const overflow = row.offsetTop + row.offsetHeight - (list.scrollTop + list.clientHeight);
    if (overflow > 0) list.scrollTop += overflow;
  }, [selectedId]);

  return (
    <aside className={`flex flex-col gap-3 rounded-2xl border card-surface p-4 ${className}`}>
      <div>
        <div className="font-semibold">Structural elements</div>
        {total === 0 && (
          <div className="text-sm muted">Find the walls, floors and ceilings in this scan, then check the results.</div>
        )}
      </div>

      {total > 0 && (
        <div>
          <ProgressBar value={(reviewed / total) * 100} label={`${reviewed} / ${total} reviewed`} color="accent" />
          {reviewed === total && !detecting && (
            <div className="mt-1 text-sm">
              {anyConfirmed
                ? "✓ Review complete. Ready for the Gantt chart."
                : "Everything was declined, so the Gantt chart will skip this scan."}
            </div>
          )}
        </div>
      )}

      <div className="space-y-2">
        {total > 0 && (
          <Button disabled={highConfidence === 0 || busy !== null || detecting} onClick={api.confirmAllHighConfidence}>
            {busy === "confirm-all" ? "Confirming…" : `Confirm all high-confidence (${highConfidence})`}
          </Button>
        )}
        <Button
          variant={total > 0 ? "secondary" : "primary"}
          disabled={loading || detecting || busy !== null}
          title={total > 0 ? "Runs detection again. Elements you already reviewed are kept." : undefined}
          onClick={api.detect}
        >
          {detecting || busy === "detect" ? "Detecting elements…" : total > 0 ? "Detect again" : "Detect elements"}
        </Button>
      </div>

      {error && !detecting && (
        <div role="alert" className="rounded-xl bg-red-700 px-3 py-2 text-sm text-white break-words">
          {error}
        </div>
      )}
      {loading && <div className="text-sm muted">Loading elements…</div>}
      {detection?.status === "done" && total === 0 && !detecting && (
        <div className="text-sm muted">No structural elements were found in this scan.</div>
      )}

      {selected && (
        <ElementDetail
          key={selected.id}
          element={selected}
          disabled={busy !== null}
          onReview={(review) => void api.review(selected.id, review)}
          onClose={() => onSelect(null)}
        />
      )}

      {total > 0 && (
        <ul ref={listRef} className="relative min-h-40 flex-1 overflow-y-auto -mx-2">
          {sorted.map((el) => (
            <li key={el.id} data-element-id={el.id}>
              <button
                type="button"
                aria-pressed={el.id === selectedId}
                onClick={() => onSelect(el.id === selectedId ? null : el.id)}
                className={[
                  "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm",
                  el.id === selectedId ? "surface-2" : "",
                  el.status === "declined" ? "opacity-60" : "",
                ].join(" ")}
              >
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: LABEL_COLORS[el.label] }} />
                <span className="min-w-0 flex-1">
                  <span className="font-medium">{LABEL_NAMES[el.label]}</span>{" "}
                  <span className="muted">
                    {guessText(el)} · {el.areaM2.toFixed(1)} m²
                  </span>
                </span>
                <StatusBadge element={el} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {detection?.planeLimitReached && total > 0 && (
        <div className="text-xs muted">This scan has many surfaces. Some of the smaller ones are not listed.</div>
      )}
    </aside>
  );
}
