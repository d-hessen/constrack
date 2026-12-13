// End-to-end tests of the schedule routes against a real MongoDB.
// Skipped unless MONGODB_TEST_URI is set, e.g.:
//   docker run -d -p 27017:27017 mongo:7
//   MONGODB_TEST_URI=mongodb://localhost:27017/constrack_test npm test
// The test database is dropped at the start and the end.
/* eslint-disable @typescript-eslint/no-explicit-any -- assertions read untyped JSON responses */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "net";
import type { Server } from "http";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

const URI = process.env.MONGODB_TEST_URI;
process.env.JWT_SECRET = "schedule-test-secret";
// Templates are read from <cwd>/seed, as in production.
process.chdir(fileURLToPath(new URL("..", import.meta.url)));

describe("schedule routes", { skip: !URI && "MONGODB_TEST_URI is not set" }, () => {
  let server: Server;
  let base = "";
  let models: typeof import("../src/models.js");
  const tokenA = jwt.sign({ userId: "user-a" }, "schedule-test-secret");
  const tokenB = jwt.sign({ userId: "user-b" }, "schedule-test-secret");
  let projectId = "";
  let runId = "";

  const call = async (method: string, path: string, body?: unknown, token = tokenA) => {
    const res = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  before(async () => {
    await mongoose.connect(URI!);
    await mongoose.connection.dropDatabase();
    models = await import("../src/models.js");
    const { createApp } = await import("../src/app.js");
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

    const project = await models.ProjectModel.create({ name: "Test", createdAtISO: new Date().toISOString(), userId: "user-a" });
    projectId = String(project._id);
    // Scans at the start of week 13 and week 15 of a project that starts 2026-01-04.
    const scan = (name: string, capturedAtISO: string) =>
      models.ScanModel.create({ projectId, name, sizeBytes: 1, capturedAtISO, uploadedAtISO: capturedAtISO, filePath: "/dev/null" });
    const [t1, t2] = await Promise.all([scan("week 13", "2026-03-29"), scan("week 15", "2026-04-12")]);
    const run = await models.RunModel.create({
      projectId, createdAtISO: new Date().toISOString(), t1ScanId: String(t1._id), t2ScanId: String(t2._id),
      status: "done", alignmentConfidence: "high", addedVolumeM3: 18.4, removedVolumeM3: 0.02,
    });
    runId = String(run._id);
  });

  after(async () => {
    server?.close();
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  test("lists the built-in template", async () => {
    const r = await call("GET", "/schedule/templates");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.map((t: any) => t.key), ["residential-4-floors"]);
  });

  test("a new project has no schedule", async () => {
    const r = await call("GET", `/projects/${projectId}/schedule`);
    assert.equal(r.status, 200);
    assert.equal(r.body.schedule, null);
  });

  test("the run check needs a start date and a schedule", async () => {
    assert.equal((await call("GET", `/runs/${runId}/schedule-check`)).status, 400);
  });

  test("imports the template and saves the start date", async () => {
    const r = await call("PUT", `/projects/${projectId}/schedule`, { template: "residential-4-floors", startDateISO: "2026-01-04" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.schedule.tasks.length, 52);
    assert.equal(r.body.schedule.milestones.length, 7);
    assert.equal(r.body.schedule.totalWeeks, 84);
    assert.equal(r.body.startDateISO, "2026-01-04");
    const project = await models.ProjectModel.findById(projectId).lean();
    assert.equal(project?.startDateISO, "2026-01-04");
  });

  test("the run check lists what should be active and compares it with the scan", async () => {
    const r = await call("GET", `/runs/${runId}/schedule-check`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.t1.week, 13);
    assert.equal(r.body.t2.week, 15);
    // Weeks 13–14: foundation backfill (B6), ground-floor formwork (C1) and pours (C2).
    assert.deepEqual(r.body.tasksInWindow.map((t: any) => t.id).sort(), ["B6", "C1", "C2"]);
    assert.deepEqual(r.body.activeAtT2.map((t: any) => t.id).sort(), ["C1", "C2"]);
    assert.equal(r.body.signals.add.verdict, "consistent");
    assert.equal(r.body.signals.remove.verdict, "idle");
    assert.deepEqual(r.body.milestonesInWindow.map((m: any) => m.id), ["M2"]);
    assert.equal(r.body.t2Scan.name, "week 15");
  });

  test("a custom import replaces the old schedule completely", async () => {
    const r = await call("PUT", `/projects/${projectId}/schedule`, {
      schedule: { name: "Small", tasks: [{ id: "X", name: "Only task", startWeek: 1, endWeek: 3, scanSignal: "add" }] },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const g = await call("GET", `/projects/${projectId}/schedule`);
    assert.deepEqual(g.body.schedule.tasks.map((t: any) => t.id), ["X"]);
    assert.deepEqual(g.body.schedule.milestones, []);
    assert.equal(g.body.schedule.name, "Small");
  });

  test("an invalid schedule is rejected with every error", async () => {
    const r = await call("PUT", `/projects/${projectId}/schedule`, {
      schedule: { tasks: [{ id: "X", name: "x", startWeek: 3, endWeek: 1, dependsOn: ["nope"] }] },
    });
    assert.equal(r.status, 400);
    assert.equal(r.body.details.length, 2);
    assert.equal((await call("PUT", `/projects/${projectId}/schedule`, { template: "castle" })).status, 400);
    assert.equal((await call("PUT", `/projects/${projectId}/schedule`, {})).status, 400);
    assert.equal((await call("PUT", `/projects/${projectId}/schedule`, { template: "residential-4-floors", startDateISO: "soon" })).status, 400);
  });

  test("another user can't see, change or check the schedule", async () => {
    assert.equal((await call("GET", `/projects/${projectId}/schedule`, undefined, tokenB)).status, 404);
    assert.equal((await call("PUT", `/projects/${projectId}/schedule`, { template: "residential-4-floors" }, tokenB)).status, 404);
    assert.equal((await call("DELETE", `/projects/${projectId}/schedule`, undefined, tokenB)).status, 404);
    assert.equal((await call("GET", `/runs/${runId}/schedule-check`, undefined, tokenB)).status, 404);
    assert.equal((await call("GET", `/projects/not-an-id/schedule`)).status, 404);
    assert.equal((await call("GET", `/runs/not-an-id/schedule-check`)).status, 404);
  });

  test("requests without a token are refused", async () => {
    const res = await fetch(`${base}/projects/${projectId}/schedule`);
    assert.equal(res.status, 401);
  });

  test("a run that is still processing can't be checked", async () => {
    const run = await models.RunModel.findById(runId).lean();
    const busy = await models.RunModel.create({ ...run, _id: undefined, status: "processing" });
    assert.equal((await call("GET", `/runs/${busy._id}/schedule-check`)).status, 409);
  });

  test("deleting the schedule works and is reported", async () => {
    const d = await call("DELETE", `/projects/${projectId}/schedule`);
    assert.deepEqual(d.body, { ok: true, deleted: true });
    assert.equal((await call("GET", `/projects/${projectId}/schedule`)).body.schedule, null);
    assert.equal((await call("GET", `/runs/${runId}/schedule-check`)).status, 404);
  });

  test("the old demo endpoints still answer", async () => {
    const r = await call("POST", "/schedule/sync", { provider: "msproject", token: "t" });
    assert.equal(r.status, 200);
    assert.equal(r.body.tasks.length, 4);
  });
});
