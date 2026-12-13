// Unit tests for utils/schedule.ts: week maths, planned progress, validation and the run check.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activeTasksAt,
  findCycle,
  plannedOverallPctAt,
  plannedPctAt,
  scheduleCheck,
  taskStateAt,
  validateSchedule,
  weekDates,
  weekNumber,
  weekPosition,
  type ScheduleTask,
} from "../src/utils/schedule.js";

const START = "2026-01-04"; // a Sunday, like an Israeli work week

function task(id: string, startWeek: number, endWeek: number, extra: Partial<ScheduleTask> = {}): ScheduleTask {
  return {
    id, name: id, startWeek, endWeek, durationWeeks: endWeek - startWeek + 1,
    dependsOn: [], critical: false, trades: [], scanSignal: "add", ...extra,
  };
}

test("week 1 is the 7 days from the start date", () => {
  assert.equal(weekNumber(START, "2026-01-04"), 1);
  assert.equal(weekNumber(START, "2026-01-10T23:59:00Z"), 1);
  assert.equal(weekNumber(START, "2026-01-11"), 2);
  assert.equal(weekNumber(START, "2026-01-03"), 0); // before the start
  assert.deepEqual(weekDates(START, 1), { fromISO: "2026-01-04", toISO: "2026-01-10" });
  assert.deepEqual(weekDates(START, 13), { fromISO: "2026-03-29", toISO: "2026-04-04" });
  assert.equal(weekPosition(START, "2026-01-07T12:00:00Z"), 0.5);
});

test("invalid dates throw a readable error", () => {
  assert.throws(() => weekNumber("not a date", "2026-01-01"), /project start date is not a valid date/);
  assert.throws(() => weekNumber(START, ""), /scan date is not a valid date/);
});

test("planned progress is linear across the bar, and a 1-week task lasts a full week", () => {
  const t = task("T", 3, 4); // weeks 3–4 → positions 2 to 4
  assert.equal(plannedPctAt(t, 1.9), 0);
  assert.equal(plannedPctAt(t, 2), 0);
  assert.equal(plannedPctAt(t, 3), 50);
  assert.equal(plannedPctAt(t, 4), 100);
  assert.equal(plannedPctAt(t, 9), 100);
  const one = task("One", 12, 12);
  assert.equal(plannedPctAt(one, 11.5), 50);
  assert.equal(taskStateAt(one, 11), "not_started");
  assert.equal(taskStateAt(one, 11.1), "active");
  assert.equal(taskStateAt(one, 12), "done");
});

test("active tasks and the duration-weighted overall plan", () => {
  const tasks = [task("A", 1, 2), task("B", 2, 5), task("C", 6, 6)];
  assert.deepEqual(activeTasksAt(tasks, 1.5).map((t) => t.id), ["A", "B"]);
  assert.deepEqual(activeTasksAt(tasks, 5.5).map((t) => t.id), ["C"]);
  assert.equal(plannedOverallPctAt(tasks, 0), 0);
  assert.equal(plannedOverallPctAt(tasks, 6), 100);
  // At position 2: A done (2 weeks), B 1/4 done (1 of 4 weeks), C 0 → 3 of 7 weeks.
  assert.equal(Math.round(plannedOverallPctAt(tasks, 2) * 1000) / 1000, Math.round((3 / 7) * 100 * 1000) / 1000);
});

test("validation cleans a good schedule and recomputes durations", () => {
  const r = validateSchedule({
    name: "  Demo ",
    tasks: [
      { id: "A", name: "Dig", startWeek: 1, endWeek: 2, durationWeeks: 99, scanSignal: "remove", extra: "dropped" },
      { id: "B", name: "Pour", startWeek: 3, endWeek: 3, dependsOn: ["A"], critical: true, floor: 0 },
    ],
    milestones: [{ id: "M1", name: "Done", week: 3 }],
  });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.schedule.name, "Demo");
  assert.equal(r.schedule.tasks[0].durationWeeks, 2);
  assert.equal(r.schedule.tasks[1].scanSignal, "hidden"); // default
  assert.equal(r.schedule.tasks[1].floor, 0);
  assert.equal("extra" in r.schedule.tasks[0], false);
});

test("validation reports every problem at once", () => {
  const r = validateSchedule({
    tasks: [
      { id: "A", name: "", startWeek: 0, endWeek: 2 },
      { id: "A", name: "Dup", startWeek: 5, endWeek: 3, dependsOn: ["Z"], scanSignal: "teleport" },
    ],
    milestones: [{ id: "M1", name: "No week" }],
  });
  assert.equal(r.ok, false);
  if (r.ok) return;
  const all = r.errors.join("\n");
  for (const bit of ["name is required", "startWeek must be", "duplicate id", "endWeek is before startWeek", "unknown task Z", "scanSignal must be one of", "milestones[0]"]) {
    assert.match(all, new RegExp(bit.replace(/[[\]]/g, "\\$&")));
  }
  assert.equal(validateSchedule({}).ok, false);
  assert.equal(validateSchedule(null).ok, false);
});

test("dependency cycles are found", () => {
  assert.equal(findCycle([task("A", 1, 1), task("B", 2, 2, { dependsOn: ["A"] })]), null);
  const c = findCycle([task("A", 1, 1, { dependsOn: ["C"] }), task("B", 1, 1, { dependsOn: ["A"] }), task("C", 1, 1, { dependsOn: ["B"] })]);
  assert.ok(c);
  assert.equal(c![0], c![c!.length - 1]);
  const r = validateSchedule({ tasks: [{ id: "A", name: "a", startWeek: 1, endWeek: 1, dependsOn: ["A"] }] });
  assert.equal(r.ok, false);
});

test("schedule check: planned additions with detected volume are consistent", () => {
  const tasks = [
    task("Dig", 1, 2, { scanSignal: "remove" }),
    task("Slab", 3, 3, { scanSignal: "add" }),
    task("Pipes", 3, 6, { scanSignal: "hidden" }),
    task("Permit", 4, 4, { scanSignal: "admin" }),
  ];
  // Scans at the start of week 3 and the start of week 4.
  const r = scheduleCheck({
    startDateISO: START, t1ISO: "2026-01-18", t2ISO: "2026-01-25",
    addedVolumeM3: 12.5, removedVolumeM3: 0.05, tasks,
    milestones: [{ id: "M", name: "Slab done", week: 3 }, { id: "N", name: "Later", week: 10 }],
  });
  assert.equal(r.t1.week, 3);
  assert.equal(r.t2.week, 4);
  assert.equal(r.daysBetweenScans, 7);
  assert.deepEqual(r.tasksInWindow.map((t) => t.id), ["Slab", "Pipes"]);
  assert.deepEqual(r.activeAtT2.map((t) => t.id), ["Pipes"]);
  assert.equal(r.tasksInWindow[0].plannedDeltaPct, 100);
  assert.equal(r.tasksInWindow[1].plannedPctAtT2, 25);
  assert.equal(r.signals.add.verdict, "consistent");
  assert.equal(r.signals.remove.verdict, "idle"); // 0.05 m³ is under the 0.1 m³ noise floor
  assert.deepEqual(r.notMeasurable, { hidden: ["Pipes"], admin: [] });
  assert.deepEqual(r.milestonesInWindow.map((m) => m.id), ["M"]);
  assert.deepEqual(r.warnings, []);
});

test("schedule check: missing and unplanned changes", () => {
  const tasks = [task("Pour", 1, 1, { scanSignal: "add" }), task("Strip", 5, 5, { scanSignal: "remove" })];
  const missing = scheduleCheck({ startDateISO: START, t1ISO: "2026-01-04", t2ISO: "2026-01-11", addedVolumeM3: 0, removedVolumeM3: 3, tasks, milestones: [] });
  assert.equal(missing.signals.add.verdict, "missing");
  assert.equal(missing.signals.remove.verdict, "unplanned");
  assert.deepEqual(missing.signals.add.plannedTaskIds, ["Pour"]);
});

test("schedule check: warnings for reversed or out-of-range scans", () => {
  const tasks = [task("A", 1, 2)];
  const reversed = scheduleCheck({ startDateISO: START, t1ISO: "2026-01-11", t2ISO: "2026-01-05", tasks, milestones: [] });
  assert.equal(reversed.tasksInWindow.length, 0);
  assert.match(reversed.warnings.join(" "), /not later than/);
  const early = scheduleCheck({ startDateISO: START, t1ISO: "2025-12-01", t2ISO: "2026-01-05", tasks, milestones: [] });
  assert.match(early.warnings.join(" "), /before the project start/);
  const late = scheduleCheck({ startDateISO: START, t1ISO: "2027-01-01", t2ISO: "2027-02-01", tasks, milestones: [] });
  assert.match(late.warnings.join(" "), /after the last scheduled week/);
});
