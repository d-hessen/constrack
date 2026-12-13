// Checks the built-in 4-storey residential Gantt template (backend/seed) against the source PDF's numbers.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { activeTasksAt, validateSchedule } from "../src/utils/schedule.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(fs.readFileSync(path.join(here, "..", "seed", "gantt-residential-4-floors.json"), "utf8"));
const checked = validateSchedule(raw);

test("the template passes validation", () => {
  assert.ok(checked.ok, checked.ok ? "" : checked.errors.join("\n"));
});

const s = checked.ok ? checked.schedule : raw;
const byId = new Map<string, any>(s.tasks.map((t: any) => [t.id, t]));

test("52 tasks in 8 phases, 29 critical, 7 milestones, 84 weeks", () => {
  assert.equal(s.tasks.length, 52);
  assert.equal(s.phases.length, 8);
  assert.equal(s.tasks.filter((t: any) => t.critical).length, 29);
  assert.equal(s.milestones.length, 7);
  assert.equal(Math.max(...s.tasks.map((t: any) => t.endWeek)), 84);
  const perPhase = Object.fromEntries(s.phases.map((p: any) => [p.id, s.tasks.filter((t: any) => t.phase === p.id).length]));
  assert.deepEqual(perPhase, { A: 4, B: 6, C: 10, D: 4, E: 6, F: 14, G: 3, H: 5 });
});

test("weeks match the PDF for key rows", () => {
  const rows: [string, number, number][] = [
    ["A1", 1, 2], ["B5", 12, 12], ["C1", 13, 16], ["C2", 14, 16], ["C9", 29, 30], ["C10", 17, 32],
    ["D1", 21, 32], ["E4", 42, 55], ["F1", 33, 44], ["F14", 72, 76], ["H5", 82, 84],
  ];
  for (const [id, a, b] of rows) {
    assert.equal(byId.get(id).startWeek, a, `${id} start`);
    assert.equal(byId.get(id).endWeek, b, `${id} end`);
  }
});

test("milestones fall on the weeks in the PDF", () => {
  assert.deepEqual(s.milestones.map((m: any) => m.week), [1, 13, 30, 34, 59, 81, 84]);
});

test("the four skeleton floors are tagged 0 to 3, and the roof works 4", () => {
  const floors = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9"].map((id) => byId.get(id).floor);
  assert.deepEqual(floors, [0, 0, 1, 1, 2, 2, 3, 3, 4]);
});

test("no task starts before every task it depends on has started", () => {
  for (const t of s.tasks) {
    for (const d of t.dependsOn) {
      assert.ok(byId.get(d).startWeek <= t.startWeek, `${t.id} starts week ${t.startWeek}, before ${d} (week ${byId.get(d).startWeek})`);
    }
  }
});

test("the structural frame is the active work in week 15", () => {
  const active = activeTasksAt(s.tasks, 14.5).map((t: any) => t.id); // middle of week 15
  assert.deepEqual(active.sort(), ["C1", "C2"]);
});
