// Gantt schedule helpers: validation, week arithmetic, and the planned-vs-detected check for a run.
//
// Time convention (matches the Gantt PDF):
//   • Week 1 is the 7 days that start on the project's startDateISO.
//   • Week k covers [start + 7·(k−1) days, start + 7·k days).
//   • A task with startWeek s and endWeek e runs from the start of week s to the END of week e,
//     so a one-week task (s = e) still lasts 7 days.
//   • Planned progress grows linearly across a task's bar: 0 % at its start, 100 % at its end.
//
// Everything here is pure (no database), so it is unit-tested directly.

export const SCAN_SIGNALS = ["add", "remove", "hidden", "admin"] as const;
/**
 * How a task shows up when two point clouds are compared:
 *   add    – new material appears (concrete, blocks, screed, cladding…)
 *   remove – material disappears (excavation, formwork stripping, clean-up)
 *   hidden – real work a scan can't measure (inside walls, thin layers, small fittings)
 *   admin  – inspections, approvals, paperwork
 */
export type ScanSignal = (typeof SCAN_SIGNALS)[number];

export type ScheduleTask = {
  id: string;
  code?: string;
  phase?: string;
  name: string;
  nameEn?: string;
  startWeek: number;
  endWeek: number;
  durationWeeks: number;
  dependsOn: string[];
  dependencyNote?: string;
  critical: boolean;
  trades: string[];
  floor?: number;
  scanSignal: ScanSignal;
};

export type ScheduleMilestone = {
  id: string;
  name: string;
  nameEn?: string;
  week: number;
  closingCondition?: string;
};

export type SchedulePhase = { id: string; code?: string; name: string; nameEn?: string };

export type ScheduleInput = {
  name: string;
  nameEn?: string;
  source?: string;
  phases: SchedulePhase[];
  tasks: ScheduleTask[];
  milestones: ScheduleMilestone[];
};

/** Below this volume (m³) a detected change is treated as scan noise. */
export const NOISE_FLOOR_M3 = 0.1;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_TASKS = 1000;
const MAX_WEEK = 520; // 10 years

// ── Validation ───────────────────────────────────────────────────────────────

type Raw = Record<string, unknown>;
const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isWeek = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_WEEK;
const optStr = (v: unknown) => (isStr(v) ? v.trim() : undefined);

/**
 * Checks an uploaded schedule and returns a clean copy.
 * Unknown fields are dropped; durationWeeks is always recomputed from the weeks.
 * Returns every problem found, not just the first one, so a user can fix a file in one go.
 */
export function validateSchedule(raw: unknown): { ok: true; schedule: ScheduleInput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const body = (raw ?? {}) as Raw;

  if (!Array.isArray(body.tasks) || body.tasks.length === 0) {
    return { ok: false, errors: ["tasks must be a non-empty array"] };
  }
  if (body.tasks.length > MAX_TASKS) {
    return { ok: false, errors: [`at most ${MAX_TASKS} tasks are allowed`] };
  }

  const tasks: ScheduleTask[] = [];
  const ids = new Set<string>();
  (body.tasks as Raw[]).forEach((raw, i) => {
    const t = (raw ?? {}) as Raw;
    const where = `tasks[${i}]${isStr(t.id) ? ` (${t.id})` : ""}`;
    if (!isStr(t.id)) return errors.push(`${where}: id is required`);
    if (ids.has(t.id)) errors.push(`${where}: duplicate id`);
    ids.add(t.id);
    if (!isStr(t.name)) errors.push(`${where}: name is required`);
    if (!isWeek(t.startWeek)) errors.push(`${where}: startWeek must be an integer from 1 to ${MAX_WEEK}`);
    if (!isWeek(t.endWeek)) errors.push(`${where}: endWeek must be an integer from 1 to ${MAX_WEEK}`);
    const startWeek = t.startWeek as number;
    const endWeek = t.endWeek as number;
    if (isWeek(startWeek) && isWeek(endWeek) && endWeek < startWeek) {
      errors.push(`${where}: endWeek is before startWeek`);
    }
    const deps = t.dependsOn ?? [];
    if (!Array.isArray(deps) || !deps.every(isStr)) errors.push(`${where}: dependsOn must be a list of task ids`);
    const signal = (t.scanSignal ?? "hidden") as ScanSignal;
    if (!SCAN_SIGNALS.includes(signal)) errors.push(`${where}: scanSignal must be one of ${SCAN_SIGNALS.join(", ")}`);
    if (t.floor !== undefined && t.floor !== null && !Number.isInteger(t.floor)) errors.push(`${where}: floor must be an integer`);

    tasks.push({
      id: t.id.trim(),
      code: optStr(t.code),
      phase: optStr(t.phase),
      name: String(t.name ?? "").trim(),
      nameEn: optStr(t.nameEn),
      startWeek,
      endWeek,
      durationWeeks: endWeek - startWeek + 1,
      dependsOn: Array.isArray(deps) ? deps.filter(isStr).map((d) => d.trim()) : [],
      dependencyNote: optStr(t.dependencyNote),
      critical: t.critical === true,
      trades: Array.isArray(t.trades) ? t.trades.filter(isStr).map((s) => s.trim()) : [],
      ...(Number.isInteger(t.floor) ? { floor: t.floor as number } : {}),
      scanSignal: signal,
    });
  });

  for (const t of tasks) {
    for (const d of t.dependsOn) {
      if (d === t.id) errors.push(`task ${t.id} depends on itself`);
      else if (!ids.has(d)) errors.push(`task ${t.id} depends on unknown task ${d}`);
    }
  }
  const cycle = findCycle(tasks);
  if (cycle) errors.push(`dependency cycle: ${cycle.join(" → ")}`);

  const milestones: ScheduleMilestone[] = [];
  if (body.milestones !== undefined && !Array.isArray(body.milestones)) errors.push("milestones must be an array");
  (Array.isArray(body.milestones) ? (body.milestones as Raw[]) : []).forEach((raw, i) => {
    const m = (raw ?? {}) as Raw;
    if (!isStr(m.id) || !isStr(m.name) || !isWeek(m.week)) {
      errors.push(`milestones[${i}]: id, name and week (integer ≥ 1) are required`);
      return;
    }
    milestones.push({ id: m.id.trim(), name: m.name.trim(), nameEn: optStr(m.nameEn), week: m.week, closingCondition: optStr(m.closingCondition) });
  });

  const phases: SchedulePhase[] = [];
  for (const raw of Array.isArray(body.phases) ? (body.phases as Raw[]) : []) {
    const p = (raw ?? {}) as Raw;
    if (isStr(p.id) && isStr(p.name)) phases.push({ id: p.id.trim(), code: optStr(p.code), name: p.name.trim(), nameEn: optStr(p.nameEn) });
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    schedule: {
      name: optStr(body.name) ?? "Imported schedule",
      nameEn: optStr(body.nameEn),
      source: optStr(body.source),
      phases,
      tasks,
      milestones,
    },
  };
}

/** Returns one dependency cycle as a list of ids (first id repeated at the end), or null. */
export function findCycle(tasks: Pick<ScheduleTask, "id" | "dependsOn">[]): string[] | null {
  const deps = new Map(tasks.map((t) => [t.id, t.dependsOn]));
  const state = new Map<string, 1 | 2>(); // 1 = on the current path, 2 = finished
  const path: string[] = [];

  const visit = (id: string): string[] | null => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...path.slice(path.indexOf(id)), id];
    state.set(id, 1);
    path.push(id);
    for (const d of deps.get(id) ?? []) {
      if (!deps.has(d)) continue;
      const c = visit(d);
      if (c) return c;
    }
    path.pop();
    state.set(id, 2);
    return null;
  };

  for (const t of tasks) {
    const c = visit(t.id);
    if (c) return c;
  }
  return null;
}

// ── Week arithmetic ──────────────────────────────────────────────────────────

/** Parses an ISO date; throws a readable error for anything else. */
export function parseDate(iso: string, label = "date"): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`${label} is not a valid date: ${iso}`);
  return ms;
}

/**
 * Position of a date on the schedule's time axis, in weeks since the start.
 * 0 = the first moment of week 1, 1.5 = the middle of week 2. Negative before the start.
 */
export function weekPosition(startISO: string, dateISO: string): number {
  return (parseDate(dateISO, "scan date") - parseDate(startISO, "project start date")) / (7 * MS_PER_DAY);
}

/** The schedule week (1-based) a date falls in. Dates before the start give 0 or less. */
export function weekNumber(startISO: string, dateISO: string): number {
  return Math.floor(weekPosition(startISO, dateISO)) + 1;
}

/** First and last calendar day of a schedule week (ISO dates, YYYY-MM-DD). */
export function weekDates(startISO: string, week: number): { fromISO: string; toISO: string } {
  const start = parseDate(startISO, "project start date");
  const from = new Date(start + (week - 1) * 7 * MS_PER_DAY);
  const to = new Date(start + (week * 7 - 1) * MS_PER_DAY);
  return { fromISO: from.toISOString().slice(0, 10), toISO: to.toISOString().slice(0, 10) };
}

/** Planned completion (0–100) of a task at a position on the time axis (see weekPosition). */
export function plannedPctAt(task: Pick<ScheduleTask, "startWeek" | "endWeek">, position: number): number {
  const begin = task.startWeek - 1;
  const end = task.endWeek;
  if (position <= begin) return 0;
  if (position >= end) return 100;
  return ((position - begin) / (end - begin)) * 100;
}

export type TaskState = "not_started" | "active" | "done";

export function taskStateAt(task: Pick<ScheduleTask, "startWeek" | "endWeek">, position: number): TaskState {
  const pct = plannedPctAt(task, position);
  return pct <= 0 ? "not_started" : pct >= 100 ? "done" : "active";
}

/** Tasks that should be in progress at a position (started, not finished). */
export function activeTasksAt<T extends Pick<ScheduleTask, "startWeek" | "endWeek">>(tasks: T[], position: number): T[] {
  return tasks.filter((t) => taskStateAt(t, position) === "active");
}

/** Planned completion of the whole schedule, weighting each task by its duration. */
export function plannedOverallPctAt(tasks: Pick<ScheduleTask, "startWeek" | "endWeek" | "durationWeeks">[], position: number): number {
  const total = tasks.reduce((s, t) => s + t.durationWeeks, 0);
  if (total === 0) return 0;
  return tasks.reduce((s, t) => s + (plannedPctAt(t, position) / 100) * t.durationWeeks, 0) / total * 100;
}

const round1 = (x: number) => Math.round(x * 10) / 10;

// ── Planned vs detected, for one run ─────────────────────────────────────────

export type SignalVerdict =
  /** Planned work of this kind and a matching change was detected. */
  | "consistent"
  /** Planned work of this kind, but the scans show no change above the noise floor. */
  | "missing"
  /** A change was detected, but no planned task of this kind ran between the scans. */
  | "unplanned"
  /** Nothing planned and nothing detected. */
  | "idle";

export type ScheduleCheckInput = {
  startDateISO: string;
  t1ISO: string;
  t2ISO: string;
  addedVolumeM3?: number;
  removedVolumeM3?: number;
  tasks: ScheduleTask[];
  milestones: ScheduleMilestone[];
  noiseFloorM3?: number;
};

export type ScheduleCheckTask = {
  id: string;
  code?: string;
  name: string;
  nameEn?: string;
  startWeek: number;
  endWeek: number;
  critical: boolean;
  floor?: number;
  scanSignal: ScanSignal;
  plannedPctAtT1: number;
  plannedPctAtT2: number;
  /** Planned progress made between the two scans, in percentage points of this task. */
  plannedDeltaPct: number;
  stateAtT2: TaskState;
};

export type ScheduleCheckResult = {
  startDateISO: string;
  t1: { dateISO: string; week: number };
  t2: { dateISO: string; week: number };
  daysBetweenScans: number;
  noiseFloorM3: number;
  /** Tasks with planned progress between the two scans, in schedule order. */
  tasksInWindow: ScheduleCheckTask[];
  /** Tasks that should be in progress on the T2 scan date. */
  activeAtT2: ScheduleCheckTask[];
  milestonesInWindow: ScheduleMilestone[];
  plannedOverallPctAtT1: number;
  plannedOverallPctAtT2: number;
  signals: {
    add: { plannedTaskIds: string[]; detectedM3: number; verdict: SignalVerdict };
    remove: { plannedTaskIds: string[]; detectedM3: number; verdict: SignalVerdict };
  };
  /** Planned work in the window that a point-cloud comparison can't confirm. */
  notMeasurable: { hidden: string[]; admin: string[] };
  warnings: string[];
};

function verdict(planned: boolean, detected: boolean): SignalVerdict {
  if (planned && detected) return "consistent";
  if (planned) return "missing";
  if (detected) return "unplanned";
  return "idle";
}

/**
 * Compares what the schedule says should have happened between two scans with what the
 * change detector found. It only uses what a scan can actually see: added and removed volume.
 */
export function scheduleCheck(input: ScheduleCheckInput): ScheduleCheckResult {
  const noise = input.noiseFloorM3 ?? NOISE_FLOOR_M3;
  const p1 = weekPosition(input.startDateISO, input.t1ISO);
  const p2 = weekPosition(input.startDateISO, input.t2ISO);
  const warnings: string[] = [];
  if (p2 <= p1) warnings.push("The T2 scan is not later than the T1 scan, so no planned progress falls between them.");
  if (p1 < 0) warnings.push("The T1 scan was taken before the project start date.");
  const lastWeek = Math.max(0, ...input.tasks.map((t) => t.endWeek));
  if (p1 >= lastWeek) warnings.push("Both scans are after the last scheduled week.");

  const rows: ScheduleCheckTask[] = input.tasks.map((t) => {
    const a = plannedPctAt(t, p1);
    const b = plannedPctAt(t, p2);
    return {
      id: t.id,
      code: t.code,
      name: t.name,
      nameEn: t.nameEn,
      startWeek: t.startWeek,
      endWeek: t.endWeek,
      critical: t.critical,
      floor: t.floor,
      scanSignal: t.scanSignal,
      plannedPctAtT1: round1(a),
      plannedPctAtT2: round1(b),
      plannedDeltaPct: round1(Math.max(0, b - a)),
      stateAtT2: taskStateAt(t, p2),
    };
  });

  const inWindow = rows.filter((r) => r.plannedDeltaPct > 0);
  const idsWith = (s: ScanSignal) => inWindow.filter((r) => r.scanSignal === s).map((r) => r.id);
  const added = Math.max(0, input.addedVolumeM3 ?? 0);
  const removed = Math.max(0, input.removedVolumeM3 ?? 0);
  const plannedAdd = idsWith("add");
  const plannedRemove = idsWith("remove");

  const w1 = Math.floor(p1) + 1;
  const w2 = Math.floor(p2) + 1;
  return {
    startDateISO: input.startDateISO,
    t1: { dateISO: input.t1ISO, week: w1 },
    t2: { dateISO: input.t2ISO, week: w2 },
    daysBetweenScans: round1((p2 - p1) * 7),
    noiseFloorM3: noise,
    tasksInWindow: inWindow,
    activeAtT2: rows.filter((r) => r.stateAtT2 === "active"),
    // A milestone is due at the end of its week.
    milestonesInWindow: input.milestones.filter((m) => m.week > p1 && m.week <= p2),
    plannedOverallPctAtT1: round1(plannedOverallPctAt(input.tasks, p1)),
    plannedOverallPctAtT2: round1(plannedOverallPctAt(input.tasks, p2)),
    signals: {
      add: { plannedTaskIds: plannedAdd, detectedM3: added, verdict: verdict(plannedAdd.length > 0, added > noise) },
      remove: { plannedTaskIds: plannedRemove, detectedM3: removed, verdict: verdict(plannedRemove.length > 0, removed > noise) },
    },
    notMeasurable: { hidden: idsWith("hidden"), admin: idsWith("admin") },
    warnings,
  };
}
