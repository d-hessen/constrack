import type { StructuralElement } from "../../../app/data/types";
import { DECLINED_COLOR, LABEL_COLORS, type ElementFilters } from "../elementInfo";

const ITEMS: { key: keyof ElementFilters; name: string; color: string }[] = [
  { key: "wall", name: "Walls", color: LABEL_COLORS.wall },
  { key: "floor", name: "Floors", color: LABEL_COLORS.floor },
  { key: "ceiling", name: "Ceilings", color: LABEL_COLORS.ceiling },
  { key: "unknown", name: "Unknown", color: LABEL_COLORS.unknown },
  { key: "declined", name: "Declined", color: DECLINED_COLOR },
];

/** Colour legend that doubles as show/hide switches. Lists only what the scan contains. */
export function ElementLegend({
  elements,
  filters,
  onChange,
}: {
  elements: StructuralElement[];
  filters: ElementFilters;
  onChange: (filters: ElementFilters) => void;
}) {
  const present = new Set(elements.map((el) => (el.status === "declined" ? "declined" : el.label)));
  return (
    <div className="flex flex-wrap gap-1.5">
      {ITEMS.filter(({ key }) => present.has(key)).map(({ key, name, color }) => (
        <button
          key={key}
          type="button"
          aria-pressed={filters[key]}
          title={filters[key] ? `Hide ${name.toLowerCase()}` : `Show ${name.toLowerCase()}`}
          onClick={() => onChange({ ...filters, [key]: !filters[key] })}
          className={[
            "flex items-center gap-1.5 rounded-full border border-white/20 bg-black/60 px-2.5 py-1 text-xs text-white transition",
            filters[key] ? "" : "opacity-60 line-through",
          ].join(" ")}
        >
          <span
            className="h-2.5 w-2.5 rounded-full border"
            style={{ borderColor: color, backgroundColor: filters[key] ? color : "transparent" }}
          />
          {name}
        </button>
      ))}
    </div>
  );
}
