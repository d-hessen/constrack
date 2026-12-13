// Gantt chart of a planned schedule, drawn with plain CSS (no chart library).
// One column per week; bars are coloured by how the task shows up in a scan.
import { useMemo } from "react";
import type { PlannedTask, ProjectSchedule } from "../../../app/data/types";
import { SIGNAL_INFO, weekEndDate, weekStartDate } from "../scheduleTime";

export type GanttMarker = { position: number; label: string; color: string };

const WEEK_PX = 16;
const ROW_PX = 26;
const LABEL_PX = 300;

type Props = {
  schedule: ProjectSchedule;
  /** Vertical lines, e.g. today and the two scans of a run (position in weeks since the start). */
  markers?: GanttMarker[];
  /** When set, other tasks are dimmed. */
  highlightIds?: Set<string>;
  criticalOnly?: boolean;
  english?: boolean;
};

export function GanttChart({ schedule, markers = [], highlightIds, criticalOnly = false, english = false }: Props) {
  const weeks = Math.max(schedule.totalWeeks, 1);
  const width = weeks * WEEK_PX;
  const taskName = (t: { name: string; nameEn?: string }) => (english && t.nameEn) || t.name;

  // Group tasks under their phase, in file order. Tasks with no known phase go last.
  const groups = useMemo(() => {
    const tasks = schedule.tasks.filter((t) => !criticalOnly || t.critical);
    const phases = schedule.phases.length ? schedule.phases : [];
    const known = new Set(phases.map((p) => p.id));
    const out = phases
      .map((p) => ({ key: p.id, code: p.code ?? p.id, title: english && p.nameEn ? p.nameEn : p.name, tasks: tasks.filter((t) => t.phase === p.id) }))
      .filter((g) => g.tasks.length > 0);
    const rest = tasks.filter((t) => !t.phase || !known.has(t.phase));
    if (rest.length) out.push({ key: "_other", code: "", title: phases.length ? "Other" : "", tasks: rest });
    return out;
  }, [schedule, criticalOnly, english]);

  const weekLabels = Array.from({ length: weeks }, (_, i) => i + 1).filter((w) => w === 1 || w % 4 === 0);

  const tooltip = (t: PlannedTask) => {
    const dates = schedule.startDateISO
      ? ` (${weekStartDate(schedule.startDateISO, t.startWeek)} → ${weekEndDate(schedule.startDateISO, t.endWeek)})`
      : "";
    return [
      `${t.code ?? t.id} ${t.name}${t.nameEn ? ` / ${t.nameEn}` : ""}`,
      `Weeks ${t.startWeek}–${t.endWeek}, ${t.durationWeeks} wk${dates}`,
      t.dependsOn.length ? `Depends on: ${t.dependencyNote ?? t.dependsOn.join(", ")}` : "",
      t.trades.length ? `Trades: ${t.trades.join(", ")}` : "",
      `Scan: ${SIGNAL_INFO[t.scanSignal].label}${t.critical ? " · critical path" : ""}`,
    ].filter(Boolean).join("\n");
  };

  return (
    <div className="overflow-x-auto rounded-xl border border-app">
      <div style={{ width: LABEL_PX + width }} className="relative text-xs">
        {/* Header: week numbers and milestones */}
        <div className="flex sticky top-0 z-20 card-surface border-b border-app">
          <div style={{ width: LABEL_PX }} className="shrink-0 px-3 py-2 font-medium sticky left-0 z-30 card-surface border-r border-app">
            Task
          </div>
          <div className="relative" style={{ width, height: 44 }}>
            {weekLabels.map((w) => (
              <div key={w} className="absolute top-1 muted" style={{ left: (w - 1) * WEEK_PX + 2 }}>
                {w}
              </div>
            ))}
            {schedule.milestones.map((m) => (
              <div
                key={m.id}
                title={`${m.name}${m.nameEn ? ` / ${m.nameEn}` : ""}\nEnd of week ${m.week}${m.closingCondition ? `\n${m.closingCondition}` : ""}`}
                className="absolute"
                style={{ left: m.week * WEEK_PX - 6, top: 24, width: 12, height: 12, background: "#facc15", transform: "rotate(45deg)" }}
              />
            ))}
          </div>
        </div>

        {/* Rows */}
        {groups.map((g) => (
          <div key={g.key}>
            {g.title && (
              <div className="flex border-b border-app" style={{ height: ROW_PX }}>
                <div style={{ width: LABEL_PX }} className="shrink-0 px-3 flex items-center gap-2 font-semibold sticky left-0 z-10 card-surface border-r border-app">
                  {g.code && <bdi className="muted w-9 shrink-0 font-normal">{g.code}</bdi>}
                  <bdi>{g.title}</bdi>
                </div>
                <div style={{ width }} />
              </div>
            )}
            {g.tasks.map((t) => {
              const dim = highlightIds && !highlightIds.has(t.id);
              return (
                <div key={t.id} className="flex border-b border-app" style={{ height: ROW_PX }}>
                  <div
                    style={{ width: LABEL_PX }}
                    className="shrink-0 px-3 flex items-center gap-2 sticky left-0 z-10 card-surface border-r border-app"
                    title={tooltip(t)}
                  >
                    <bdi className="muted w-9 shrink-0">{t.code ?? t.id}</bdi>
                    <bdi className="truncate">{taskName(t)}</bdi>
                    {t.critical && <span className="ml-auto text-red-400" title="Critical path">★</span>}
                  </div>
                  <div className="relative" style={{ width }}>
                    <div
                      title={tooltip(t)}
                      className="absolute rounded"
                      style={{
                        left: (t.startWeek - 1) * WEEK_PX + 1,
                        width: t.durationWeeks * WEEK_PX - 2,
                        top: 6,
                        height: ROW_PX - 12,
                        background: SIGNAL_INFO[t.scanSignal].color,
                        opacity: dim ? 0.25 : 0.9,
                        boxShadow: t.critical ? "0 0 0 2px #ef4444" : undefined,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ))}

        {/* Vertical lines every 4 weeks, then markers on top */}
        <div className="absolute pointer-events-none" style={{ left: LABEL_PX, top: 0, bottom: 0, width }}>
          {weekLabels.filter((w) => w > 1).map((w) => (
            <div key={w} className="absolute top-0 bottom-0" style={{ left: (w - 1) * WEEK_PX, borderLeft: "1px dashed var(--border)" }} />
          ))}
          {markers
            .filter((m) => m.position >= 0 && m.position <= weeks)
            .map((m) => (
              <div key={m.label} className="absolute top-0 bottom-0" style={{ left: m.position * WEEK_PX, borderLeft: `2px solid ${m.color}` }}>
                <span className="absolute top-0 left-1 whitespace-nowrap px-1 rounded text-[10px] font-semibold" style={{ background: m.color, color: "#0b1224" }}>
                  {m.label}
                </span>
              </div>
            ))}
        </div>
      </div>
    </div>
  );
}

export function GanttLegend() {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs muted">
      {Object.entries(SIGNAL_INFO).map(([k, v]) => (
        <span key={k} className="flex items-center gap-1" title={v.hint}>
          <span className="inline-block w-3 h-3 rounded-sm" style={{ background: v.color }} />
          {v.label}
        </span>
      ))}
      <span className="flex items-center gap-1">
        <span className="inline-block w-3 h-3 rounded-sm" style={{ boxShadow: "0 0 0 2px #ef4444" }} />
        Critical path
      </span>
      <span className="flex items-center gap-1">
        <span className="inline-block w-2.5 h-2.5" style={{ background: "#facc15", transform: "rotate(45deg)" }} />
        Milestone
      </span>
    </div>
  );
}
