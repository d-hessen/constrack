// Schedule routes, mounted at /api (see app.ts).
//
//   GET    /api/schedule/templates                list the built-in Gantt templates
//   GET    /api/projects/:projectId/schedule      the project's planned schedule (or null)
//   PUT    /api/projects/:projectId/schedule      import / replace it, from a JSON body or a template
//   DELETE /api/projects/:projectId/schedule      remove it
//   GET    /api/runs/:runId/schedule-check        planned tasks vs what the run detected
//
// The older /schedule/sync and /work-diary demo endpoints are kept below unchanged.
import fs from "fs";
import path from "path";
import mongoose from "mongoose";
import { Router, type Request } from "express";
import { authenticateToken } from "../middleware/auth.js";
import { ProjectModel, RunModel, ScanModel, ScheduleModel, type ScheduleDoc } from "../models.js";
import { scheduleCheck, validateSchedule, weekNumber, weekDates } from "../utils/schedule.js";

export const router = Router();

// ── Templates ────────────────────────────────────────────────────────────────

/** Built-in schedules shipped in backend/seed (resolved from the backend folder, like python/). */
const TEMPLATES: Record<string, { file: string; title: string }> = {
  "residential-4-floors": {
    file: "gantt-residential-4-floors.json",
    title: "4-storey residential building, 52 tasks, 84 weeks",
  },
};
const SEED_DIR = path.resolve(process.cwd(), "seed");

export function loadTemplate(key: string): unknown | null {
  const t = TEMPLATES[key];
  if (!t) return null;
  return JSON.parse(fs.readFileSync(path.join(SEED_DIR, t.file), "utf8"));
}

router.get("/schedule/templates", authenticateToken, (_req, res) => {
  res.json(Object.entries(TEMPLATES).map(([key, t]) => ({ key, title: t.title })));
});

// ── Helpers ──────────────────────────────────────────────────────────────────

async function findOwnedProject(projectId: string, userId: string) {
  if (!mongoose.isObjectIdOrHexString(projectId)) return null;
  return ProjectModel.findOne({ _id: projectId, userId }).lean();
}

/** authenticateToken puts the JWT payload on req.user. */
const userIdOf = (req: Request) => (req as Request & { user: { userId: string } }).user.userId;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const isValidDate = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));

function toResponse(doc: ScheduleDoc, startDateISO?: string) {
  const today = new Date().toISOString();
  const currentWeek = startDateISO ? weekNumber(startDateISO, today) : null;
  return {
    projectId: doc.projectId,
    importedAtISO: doc.importedAtISO,
    name: doc.name,
    nameEn: doc.nameEn,
    source: doc.source,
    startDateISO: startDateISO ?? null,
    currentWeek,
    totalWeeks: Math.max(0, ...doc.tasks.map((t) => t.endWeek)),
    weekDates: startDateISO && currentWeek ? weekDates(startDateISO, currentWeek) : null,
    phases: doc.phases ?? [],
    tasks: doc.tasks,
    milestones: doc.milestones ?? [],
  };
}

// ── Project schedule ─────────────────────────────────────────────────────────

router.get("/projects/:projectId/schedule", authenticateToken, async (req, res) => {
  try {
    const project = await findOwnedProject(String(req.params.projectId), userIdOf(req));
    if (!project) return res.status(404).json({ error: "Project not found" });
    const doc = await ScheduleModel.findOne({ projectId: String(project._id) }).lean();
    res.json({ schedule: doc ? toResponse(doc, project.startDateISO) : null, startDateISO: project.startDateISO ?? null });
  } catch (e) {
    console.error("GET /api/projects/:id/schedule error:", e);
    res.status(500).json({ error: errorText(e) });
  }
});

/**
 * Body: { template: "residential-4-floors" } or { schedule: { name, tasks, milestones, phases } },
 * plus an optional startDateISO that is saved on the project (week 1 starts on it).
 */
router.put("/projects/:projectId/schedule", authenticateToken, async (req, res) => {
  try {
    const userId = userIdOf(req);
    const project = await findOwnedProject(String(req.params.projectId), userId);
    if (!project) return res.status(404).json({ error: "Project not found" });
    const projectId = String(project._id);

    const { template, schedule, startDateISO } = req.body ?? {};
    if (startDateISO !== undefined && !isValidDate(startDateISO)) {
      return res.status(400).json({ error: "startDateISO is not a valid date" });
    }

    let raw: unknown;
    if (template !== undefined) {
      raw = loadTemplate(String(template));
      if (!raw) return res.status(400).json({ error: `Unknown template: ${template}` });
    } else if (schedule !== undefined) {
      raw = schedule;
    } else {
      return res.status(400).json({ error: "Send either template or schedule" });
    }

    const checked = validateSchedule(raw);
    if (!checked.ok) return res.status(400).json({ error: "The schedule is not valid", details: checked.errors });

    let start = project.startDateISO;
    if (startDateISO) {
      start = startDateISO;
      await ProjectModel.updateOne({ _id: projectId }, { startDateISO });
    }

    // Replace, not merge: a new import must not keep tasks from the old one.
    const doc = await ScheduleModel.findOneAndReplace(
      { projectId },
      { projectId, importedAtISO: new Date().toISOString(), importedBy: userId, ...checked.schedule },
      { upsert: true, returnDocument: "after", runValidators: true }
    ).lean();
    res.json({ schedule: toResponse(doc, start), startDateISO: start ?? null });
  } catch (e) {
    console.error("PUT /api/projects/:id/schedule error:", e);
    res.status(500).json({ error: errorText(e) });
  }
});

router.delete("/projects/:projectId/schedule", authenticateToken, async (req, res) => {
  try {
    const project = await findOwnedProject(String(req.params.projectId), userIdOf(req));
    if (!project) return res.status(404).json({ error: "Project not found" });
    const result = await ScheduleModel.deleteOne({ projectId: String(project._id) });
    res.json({ ok: true, deleted: result.deletedCount === 1 });
  } catch (e) {
    console.error("DELETE /api/projects/:id/schedule error:", e);
    res.status(500).json({ error: errorText(e) });
  }
});

// ── Run check ────────────────────────────────────────────────────────────────

router.get("/runs/:runId/schedule-check", authenticateToken, async (req, res) => {
  try {
    const runId = String(req.params.runId);
    if (!mongoose.isObjectIdOrHexString(runId)) return res.status(404).json({ error: "Run not found" });
    const run = await RunModel.findById(runId).lean();
    if (!run) return res.status(404).json({ error: "Run not found" });
    const project = await findOwnedProject(run.projectId, userIdOf(req));
    if (!project) return res.status(404).json({ error: "Run not found" });

    if (run.status !== "done") return res.status(409).json({ error: `The run is ${run.status}, not done yet` });
    if (!project.startDateISO) {
      return res.status(400).json({ error: "Set the project start date first. Schedule week 1 starts on it." });
    }
    const schedule = await ScheduleModel.findOne({ projectId: run.projectId }).lean();
    if (!schedule) return res.status(404).json({ error: "This project has no schedule yet" });

    const [t1, t2] = await Promise.all([ScanModel.findById(run.t1ScanId).lean(), ScanModel.findById(run.t2ScanId).lean()]);
    if (!t1 || !t2) return res.status(404).json({ error: "A scan of this run no longer exists" });
    if (!isValidDate(t1.capturedAtISO) || !isValidDate(t2.capturedAtISO)) {
      return res.status(400).json({ error: "A scan of this run has no valid capture date" });
    }

    const result = scheduleCheck({
      startDateISO: project.startDateISO,
      t1ISO: t1.capturedAtISO,
      t2ISO: t2.capturedAtISO,
      addedVolumeM3: run.addedVolumeM3,
      removedVolumeM3: run.removedVolumeM3,
      tasks: schedule.tasks,
      milestones: schedule.milestones ?? [],
    });
    res.json({
      runId,
      projectId: run.projectId,
      t1Scan: { id: run.t1ScanId, name: t1.name },
      t2Scan: { id: run.t2ScanId, name: t2.name },
      ...result,
    });
  } catch (e) {
    console.error("GET /api/runs/:id/schedule-check error:", e);
    res.status(500).json({ error: errorText(e) });
  }
});

// ── Demo endpoints (unchanged) ───────────────────────────────────────────────

router.post("/schedule/sync", async (req, res) => {
  const provider = String(req.body?.provider || "").toLowerCase();
  const token = String(req.body?.token || "").trim();
  const projectId = String(req.body?.projectId || "");
  if (!provider) return res.status(400).json({ error: "provider is required" });
  if (!token) return res.status(400).json({ error: "token is required" });

  const baseTasks = [
    { id: "T-100", name: "Site mobilization", start: "2024-10-01", finish: "2024-10-10", progressPct: 100 },
    { id: "T-200", name: "Excavation", start: "2024-10-11", finish: "2024-11-05", progressPct: 82 },
    { id: "T-300", name: "Substructure", start: "2024-11-06", finish: "2024-12-15", progressPct: 45 },
    { id: "T-400", name: "Superstructure", start: "2024-12-16", finish: "2025-02-20", progressPct: 10 },
  ];

  res.json({
    provider,
    projectId,
    status: "synced",
    fetchedAtISO: new Date().toISOString(),
    tasks: baseTasks.map((t, i) => ({
      ...t,
      providerId: `${provider.toUpperCase()}-${t.id}`,
      owner: i % 2 === 0 ? "GC" : "Subcontractor",
      critical: i < 2,
    })),
  });
});

router.get("/work-diary", async (req, res) => {
  const projectId = String(req.query.projectId || "");
  const entries = [
    {
      id: "WD-1",
      projectId,
      dateISO: new Date().toISOString(),
      crew: "Concrete",
      summary: "Poured podium slab, inspected formwork, minor rebar issue resolved.",
    },
    {
      id: "WD-2",
      projectId,
      dateISO: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      crew: "Earthworks",
      summary: "Completed north excavation, trucked spoil offsite, survey confirmation signed.",
    },
  ];
  res.json({ entries });
});
