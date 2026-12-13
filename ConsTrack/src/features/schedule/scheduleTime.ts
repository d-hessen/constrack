// Week arithmetic for the Gantt page. Mirrors backend/src/utils/schedule.ts:
// week 1 is the 7 days that start on the project start date.
import type { ScanSignal, TaskState } from "../../app/data/types";

const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;

/** Weeks since the project start (0 = first moment of week 1). null if a date is missing or invalid. */
export function weekPosition(startISO: string | null | undefined, dateISO: string | number): number | null {
  if (!startISO) return null;
  const start = Date.parse(startISO);
  const at = typeof dateISO === "number" ? dateISO : Date.parse(dateISO);
  if (!Number.isFinite(start) || !Number.isFinite(at)) return null;
  return (at - start) / MS_PER_WEEK;
}

/** Calendar date (YYYY-MM-DD) of the first day of a schedule week. */
export function weekStartDate(startISO: string, week: number): string {
  return new Date(Date.parse(startISO) + (week - 1) * MS_PER_WEEK).toISOString().slice(0, 10);
}

/** Calendar date (YYYY-MM-DD) of the last day of a schedule week. */
export function weekEndDate(startISO: string, week: number): string {
  return new Date(Date.parse(startISO) + (week * 7 - 1) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export const SIGNAL_INFO: Record<ScanSignal, { label: string; color: string; hint: string }> = {
  add: { label: "Adds material", color: "#22c55e", hint: "New material a scan can see: concrete, blocks, screed, cladding" },
  remove: { label: "Removes material", color: "#f97316", hint: "Material that disappears: excavation, formwork stripping, clean-up" },
  hidden: { label: "Not visible to a scan", color: "#60a5fa", hint: "Real work a point cloud can't measure: inside walls, thin layers, fittings" },
  admin: { label: "Inspection / approval", color: "#a78bfa", hint: "Tests, approvals and paperwork" },
};

export const STATE_LABEL: Record<TaskState, string> = {
  not_started: "Not started",
  active: "In progress",
  done: "Done",
};
