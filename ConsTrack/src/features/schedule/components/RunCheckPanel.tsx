// Planned vs detected for one comparison run: which tasks should have progressed between the
// two scans, and whether the added / removed volume the run found agrees with them.
import type { ScheduleCheck, SignalVerdict } from "../../../app/data/types";
import { ProgressBar } from "../../../components/ui/ProgressBar";
import { SIGNAL_INFO, STATE_LABEL } from "../scheduleTime";

const VERDICT: Record<SignalVerdict, { label: string; className: string; explain: (kind: string) => string }> = {
  consistent: {
    label: "Matches the plan",
    className: "bg-green-500/15 text-green-400 border-green-500/40",
    explain: (k) => `Work that ${k} material was planned, and the scans show it.`,
  },
  missing: {
    label: "Planned, not detected",
    className: "bg-red-500/15 text-red-400 border-red-500/40",
    explain: (k) => `Work that ${k} material was planned, but the scans show no change above the noise floor. Possible delay, or the work is outside the scanned area.`,
  },
  unplanned: {
    label: "Detected, not planned",
    className: "bg-amber-500/15 text-amber-400 border-amber-500/40",
    explain: (k) => `The scans show material that was ${k === "adds" ? "added" : "removed"}, but no such task was planned. Possibly ahead of schedule, or temporary objects on site.`,
  },
  idle: {
    label: "Nothing planned or seen",
    className: "border-app muted",
    explain: () => "No planned work of this kind and no change detected.",
  },
};

type Props = { check: ScheduleCheck; english: boolean };

export function RunCheckPanel({ check, english }: Props) {
  const name = (t: { name: string; nameEn?: string }) => (english && t.nameEn) || t.name;
  const byId = new Map(check.tasksInWindow.map((t) => [t.id, t]));
  const label = (id: string) => {
    const t = byId.get(id);
    return t ? `${t.code ?? t.id} ${name(t)}` : id;
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
        <Stat title="T1 scan" value={`Week ${check.t1.week}`} sub={`${check.t1Scan.name} · ${check.t1.dateISO.slice(0, 10)}`} />
        <Stat title="T2 scan" value={`Week ${check.t2.week}`} sub={`${check.t2Scan.name} · ${check.t2.dateISO.slice(0, 10)}`} />
        <Stat title="Time between scans" value={`${check.daysBetweenScans} days`} sub={`${check.tasksInWindow.length} planned tasks in this window`} />
        <Stat
          title="Planned overall progress"
          value={`${check.plannedOverallPctAtT1}% → ${check.plannedOverallPctAtT2}%`}
          sub="Schedule time, weighted by task duration"
        />
      </div>

      {check.warnings.length > 0 && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-300 space-y-1">
          {check.warnings.map((w) => <div key={w}>{w}</div>)}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {(["add", "remove"] as const).map((kind) => {
          const s = check.signals[kind];
          const v = VERDICT[s.verdict];
          return (
            <div key={kind} className="rounded-xl border border-app p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="font-medium">{SIGNAL_INFO[kind].label}</div>
                <span className={`text-xs px-2 py-0.5 rounded-full border ${v.className}`}>{v.label}</span>
              </div>
              <div className="text-sm">
                Detected: <b>{s.detectedM3.toFixed(2)} m³</b>{" "}
                <span className="muted">(noise floor {check.noiseFloorM3} m³)</span>
              </div>
              <div className="text-xs muted">{v.explain(kind === "add" ? "adds" : "removes")}</div>
              {s.plannedTaskIds.length > 0 && (
                <div className="text-xs">
                  Planned:{" "}
                  {s.plannedTaskIds.map((id, i) => (
                    <span key={id}>
                      {i > 0 && " · "}
                      <bdi>{label(id)}</bdi>
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {check.milestonesInWindow.length > 0 && (
        <div className="text-sm">
          <span className="font-medium">Milestones due between the scans: </span>
          {check.milestonesInWindow.map((m, i) => (
            <span key={m.id}>
              {i > 0 && " · "}
              <bdi>{name(m)}</bdi> (week {m.week})
            </span>
          ))}
        </div>
      )}

      {check.tasksInWindow.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left muted text-xs">
              <tr className="border-b border-app">
                <th className="py-2 pr-2">Task</th>
                <th className="py-2 pr-2">Weeks</th>
                <th className="py-2 pr-2">Scan</th>
                <th className="py-2 pr-2 w-48">Planned at T1 → T2</th>
                <th className="py-2">On T2 date</th>
              </tr>
            </thead>
            <tbody>
              {check.tasksInWindow.map((t) => (
                <tr key={t.id} className="border-b border-app">
                  <td className="py-2 pr-2">
                    <bdi className="muted mr-2">{t.code ?? t.id}</bdi>
                    <bdi>{name(t)}</bdi>
                    {t.critical && <span className="text-red-400 ml-1" title="Critical path">★</span>}
                  </td>
                  <td className="py-2 pr-2 whitespace-nowrap">{t.startWeek}–{t.endWeek}</td>
                  <td className="py-2 pr-2">
                    <span className="inline-flex items-center gap-1 text-xs" title={SIGNAL_INFO[t.scanSignal].hint}>
                      <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: SIGNAL_INFO[t.scanSignal].color }} />
                      {SIGNAL_INFO[t.scanSignal].label}
                    </span>
                  </td>
                  <td className="py-2 pr-2">
                    <div className="flex items-center gap-2">
                      <ProgressBar value={t.plannedPctAtT2} showValue={false} className="w-24" />
                      <span className="text-xs muted whitespace-nowrap">{Math.round(t.plannedPctAtT1)}% → {Math.round(t.plannedPctAtT2)}%</span>
                    </div>
                  </td>
                  <td className="py-2 text-xs">{STATE_LABEL[t.stateAtT2]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="text-sm muted">No planned work falls between these two scans.</div>
      )}

      {(check.notMeasurable.hidden.length > 0 || check.notMeasurable.admin.length > 0) && (
        <div className="text-xs muted">
          A scan can't confirm {check.notMeasurable.hidden.length + check.notMeasurable.admin.length} of these tasks
          (hidden work or inspections). Check them on site or in the work diary.
        </div>
      )}
    </div>
  );
}

function Stat({ title, value, sub }: { title: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-app p-3">
      <div className="text-xs muted">{title}</div>
      <div className="font-semibold">{value}</div>
      {sub && <div className="text-xs muted truncate" dir="auto" title={sub}>{sub}</div>}
    </div>
  );
}
