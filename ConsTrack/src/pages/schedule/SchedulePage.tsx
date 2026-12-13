// Schedule page: the project's planned Gantt chart, what should be in progress now,
// and planned-vs-detected for each comparison run.
import { useEffect, useMemo, useRef, useState } from "react";
import { Card } from "../../components/ui/Card";
import { Input } from "../../components/ui/Input";
import { Select } from "../../components/ui/Select";
import { Button } from "../../components/ui/Button";
import { useAppData } from "../../app/data/useAppData";
import { fetchScheduleCheck } from "../../app/data/api";
import type { ScheduleCheck, WorkDiaryEntry } from "../../app/data/types";
import { formatDate } from "../../app/format";
import { useSchedule } from "../../features/schedule/hooks/useSchedule";
import { GanttChart, GanttLegend, type GanttMarker } from "../../features/schedule/components/GanttChart";
import { RunCheckPanel } from "../../features/schedule/components/RunCheckPanel";
import { weekEndDate, weekPosition, weekStartDate } from "../../features/schedule/scheduleTime";

const TEMPLATE_KEY = "residential-4-floors";

export function SchedulePage() {
  const { data, updateProject, fetchWorkDiary } = useAppData();
  const projectId = data.projectId;
  const { schedule, startDateISO, loading, error, reload, importSchedule, removeSchedule } = useSchedule(projectId);

  const [english, setEnglish] = useState(false);
  const [criticalOnly, setCriticalOnly] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [startInput, setStartInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string }>();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => setStartInput(startDateISO ? startDateISO.slice(0, 10) : ""), [startDateISO]);

  // ── Import / replace ──────────────────────────────────────────────────────
  const doImport = async (body: { template: string } | { schedule: unknown }) => {
    setBusy(true);
    setMessage(undefined);
    try {
      await importSchedule({ ...body, ...(startInput ? { startDateISO: startInput } : {}) });
      setShowImport(false);
      setMessage({ kind: "ok", text: "Schedule imported." });
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (file?: File) => {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      await doImport({ schedule: parsed });
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof SyntaxError ? "That file is not valid JSON." : String(e) });
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const saveStartDate = async () => {
    if (!projectId || !startInput) return;
    setBusy(true);
    try {
      await updateProject(projectId, { startDateISO: startInput });
      await reload();
      setMessage({ kind: "ok", text: "Start date saved." });
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const onRemove = async () => {
    if (!confirmRemove) return setConfirmRemove(true);
    setConfirmRemove(false);
    try {
      await removeSchedule();
      setMessage({ kind: "ok", text: "Schedule removed." });
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    }
  };

  // ── Today ─────────────────────────────────────────────────────────────────
  const todayPos = weekPosition(startDateISO, Date.now());
  const activeNow = useMemo(() => {
    if (!schedule || todayPos === null) return [];
    return schedule.tasks.filter((t) => todayPos > t.startWeek - 1 && todayPos < t.endWeek);
  }, [schedule, todayPos]);

  // ── Run check ─────────────────────────────────────────────────────────────
  const doneRuns = useMemo(() => data.runs.filter((r) => r.status === "done"), [data.runs]);
  const [runId, setRunId] = useState<string>("");
  const [check, setCheck] = useState<ScheduleCheck | null>(null);
  const [checkError, setCheckError] = useState<string>();

  useEffect(() => {
    if (!doneRuns.find((r) => r.id === runId)) setRunId(doneRuns[0]?.id ?? "");
  }, [doneRuns, runId]);

  useEffect(() => {
    setCheck(null);
    setCheckError(undefined);
    if (!runId || !schedule || !startDateISO) return;
    let cancelled = false;
    fetchScheduleCheck(runId)
      .then((c) => !cancelled && setCheck(c))
      .catch((e) => !cancelled && setCheckError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [runId, schedule, startDateISO]);

  const scanName = (id: string) => data.scans.find((s) => s.id === id)?.name ?? "scan";

  const markers: GanttMarker[] = [];
  if (todayPos !== null) markers.push({ position: todayPos, label: "Today", color: "#e5e7eb" });
  if (check) {
    const p1 = weekPosition(check.startDateISO, check.t1.dateISO);
    const p2 = weekPosition(check.startDateISO, check.t2.dateISO);
    if (p1 !== null) markers.push({ position: p1, label: "T1", color: "#38bdf8" });
    if (p2 !== null) markers.push({ position: p2, label: "T2", color: "#f472b6" });
  }
  const highlight = check ? new Set(check.tasksInWindow.map((t) => t.id)) : undefined;

  // ── Work diary (unchanged feature) ────────────────────────────────────────
  const [diary, setDiary] = useState<WorkDiaryEntry[]>([]);
  useEffect(() => {
    if (!projectId) return;
    fetchWorkDiary()
      .then((res: { entries?: WorkDiaryEntry[] } | null) => setDiary(res?.entries ?? []))
      .catch(() => setDiary([]));
    // fetchWorkDiary changes identity on every render of the provider
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  if (!projectId) {
    return <div className="text-sm muted">Choose a project to see its schedule.</div>;
  }

  const name = (t: { name: string; nameEn?: string }) => (english && t.nameEn) || t.name;
  const currentWeek = todayPos === null ? null : Math.floor(todayPos) + 1;

  // Title of the "this week" card: before, during and after the planned weeks.
  const thisWeek = (() => {
    if (!schedule || !startDateISO || currentWeek === null) {
      return { title: "This week", subtitle: "Tasks that should be in progress today" };
    }
    const { totalWeeks } = schedule;
    if (currentWeek < 1) {
      return { title: "Not started yet", subtitle: `Week 1 starts on ${startDateISO.slice(0, 10)}` };
    }
    if (currentWeek > totalWeeks) {
      return { title: "Schedule finished", subtitle: `The plan ended in week ${totalWeeks} (${weekEndDate(startDateISO, totalWeeks)})` };
    }
    return {
      title: `Week ${currentWeek} of ${totalWeeks}`,
      subtitle: `${weekStartDate(startDateISO, currentWeek)} to ${weekEndDate(startDateISO, currentWeek)} · tasks that should be in progress`,
    };
  })();

  const importForm = (
    <div className="space-y-3">
      <Input
        label="Project start date (week 1 starts on this day)"
        type="date"
        value={startInput}
        onChange={(e) => setStartInput(e.target.value)}
      />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <Button onClick={() => doImport({ template: TEMPLATE_KEY })} disabled={busy}>
          {busy ? "Importing…" : "Use the 4-storey residential template"}
        </Button>
        <Button variant="secondary" onClick={() => fileRef.current?.click()} disabled={busy}>
          Import a JSON file
        </Button>
      </div>
      <input ref={fileRef} type="file" accept="application/json,.json" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
      <div className="text-xs muted">
        The template is the 52-task, 84-week Gantt of a 4-storey residential building. A JSON file uses the same shape:
        tasks with id, name, startWeek, endWeek, dependsOn, critical and scanSignal (add, remove, hidden or admin).
      </div>
    </div>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="text-2xl font-semibold">Schedule</div>
          <div className="text-sm muted">The planned Gantt chart, what should be in progress, and how each scan compares with it.</div>
        </div>
        {schedule && (
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={english} onChange={(e) => setEnglish(e.target.checked)} /> English names
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={criticalOnly} onChange={(e) => setCriticalOnly(e.target.checked)} /> Critical path only
            </label>
          </div>
        )}
      </div>

      {message && (
        <div className={`rounded-xl border p-3 text-sm ${message.kind === "ok" ? "border-green-500/40 text-green-400" : "border-red-500/40 text-red-400"}`}>
          {message.text}
        </div>
      )}
      {error && <div className="rounded-xl border border-red-500/40 p-3 text-sm text-red-400">{error}</div>}

      {loading && !schedule ? (
        <div className="text-sm muted">Loading schedule…</div>
      ) : !schedule ? (
        <Card title="Add a schedule" subtitle="Import the planned Gantt chart for this project">
          {importForm}
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <Card
              title={english && schedule.nameEn ? schedule.nameEn : schedule.name}
              subtitle={`Imported ${formatDate(schedule.importedAtISO)}`}
              right={
                <div className="flex gap-2">
                  <Button variant="secondary" className="!w-auto" onClick={() => setShowImport((v) => !v)}>
                    {showImport ? "Cancel" : "Replace"}
                  </Button>
                  <Button variant="secondary" className="!w-auto" onClick={onRemove} onBlur={() => setConfirmRemove(false)}>
                    {confirmRemove ? "Click to confirm" : "Remove"}
                  </Button>
                </div>
              }
            >
              {showImport ? (
                importForm
              ) : (
                <div className="space-y-3 text-sm">
                  <div className="grid grid-cols-3 gap-2">
                    <Fact label="Tasks" value={schedule.tasks.length} />
                    <Fact label="Critical" value={schedule.tasks.filter((t) => t.critical).length} />
                    <Fact label="Weeks" value={schedule.totalWeeks} />
                  </div>
                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <Input label="Start date (week 1)" type="date" value={startInput} onChange={(e) => setStartInput(e.target.value)} />
                    </div>
                    <Button
                      variant="secondary"
                      className="!w-auto"
                      onClick={saveStartDate}
                      disabled={busy || !startInput || startInput === startDateISO?.slice(0, 10)}
                    >
                      Save
                    </Button>
                  </div>
                  {schedule.source && <div className="text-xs muted">{schedule.source}</div>}
                </div>
              )}
            </Card>

            <Card
              className="lg:col-span-2"
              title={thisWeek.title}
              subtitle={thisWeek.subtitle}
            >
              {!startDateISO ? (
                <div className="text-sm muted">Set the project start date to see where the plan is today and to check runs.</div>
              ) : currentWeek !== null && currentWeek < 1 ? (
                <div className="text-sm muted">No task is due yet.</div>
              ) : currentWeek !== null && currentWeek > schedule.totalWeeks ? (
                <div className="text-sm muted">No tasks are planned after that.</div>
              ) : activeNow.length === 0 ? (
                <div className="text-sm muted">No task is planned for this week.</div>
              ) : (
                <ul className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {activeNow.map((t) => (
                    <li key={t.id} className="rounded-xl border border-app px-3 py-2 text-sm flex items-center gap-2">
                      <bdi className="muted">{t.code ?? t.id}</bdi>
                      <bdi className="truncate">{name(t)}</bdi>
                      {t.critical && <span className="text-red-400" title="Critical path">★</span>}
                      <span className="ml-auto text-xs muted whitespace-nowrap">wk {t.startWeek}–{t.endWeek}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          <Card title="Gantt chart" subtitle="Hover a bar for dates, dependencies and trades" right={<GanttLegend />}>
            <GanttChart schedule={schedule} markers={markers} highlightIds={highlight} criticalOnly={criticalOnly} english={english} />
          </Card>

          <Card
            title="Planned vs detected"
            subtitle="Which planned tasks fall between a run's two scans, and whether the scans agree"
            right={
              doneRuns.length > 0 ? (
                <div className="w-72">
                  <Select value={runId} onChange={(e) => setRunId(e.target.value)}>
                    {doneRuns.map((r) => (
                      <option key={r.id} value={r.id}>
                        {scanName(r.t1ScanId)} → {scanName(r.t2ScanId)} ({formatDate(r.createdAtISO)})
                      </option>
                    ))}
                  </Select>
                </div>
              ) : undefined
            }
          >
            {doneRuns.length === 0 ? (
              <div className="text-sm muted">No finished comparison runs yet. Compare two scans first.</div>
            ) : !startDateISO ? (
              <div className="text-sm muted">Set the project start date above to check runs against the schedule.</div>
            ) : checkError ? (
              <div className="text-sm text-red-400">{checkError}</div>
            ) : !check ? (
              <div className="text-sm muted">Checking…</div>
            ) : (
              <RunCheckPanel check={check} english={english} />
            )}
          </Card>
        </>
      )}

      <Card title="Work diary (latest)" subtitle="Field updates">
        {diary.length === 0 ? (
          <div className="text-sm muted">No diary entries yet.</div>
        ) : (
          <div className="space-y-3">
            {diary.map((d) => (
              <div key={d.id} className="rounded-xl border border-app p-3">
                <div className="flex items-center justify-between">
                  <div className="font-medium">{d.crew}</div>
                  <div className="text-xs muted">{formatDate(d.dateISO)}</div>
                </div>
                <div className="text-sm mt-1 text-app">{d.summary}</div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-xl border border-app p-2 text-center">
      <div className="text-lg font-semibold">{value}</div>
      <div className="text-xs muted">{label}</div>
    </div>
  );
}
