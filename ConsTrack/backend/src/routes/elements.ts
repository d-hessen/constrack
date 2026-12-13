// /api/elements — detect structural elements in a scan, review them, and list confirmed ones for the Gantt chart.
import mongoose from "mongoose";
import { Router } from "express";
import { authenticateToken } from "../middleware/auth.js";
import { ProjectModel, ScanModel, StructuralElementModel, type StructuralElementDoc } from "../models.js";
import { publish } from "../realtime.js";
import { startElementDetection } from "../services/elements.js";

export const router = Router();

// Anything the user doesn't own is reported as 404, never 403: the frontend treats
// 403 as an expired login and signs the user out (api.ts).

async function ownsProject(projectId: string, userId: string): Promise<boolean> {
  if (!mongoose.isObjectIdOrHexString(projectId)) return false;
  return !!(await ProjectModel.exists({ _id: projectId, userId }));
}

async function findOwnedScan(scanId: string, userId: string) {
  if (!mongoose.isObjectIdOrHexString(scanId)) return null;
  const scan = await ScanModel.findById(scanId).lean();
  return scan && (await ownsProject(scan.projectId, userId)) ? scan : null;
}

function toResponse(e: StructuralElementDoc & { _id: unknown }) {
  const { _id, ...fields } = e;
  return { id: String(_id), ...fields };
}

// ── Detection ────────────────────────────────────────────────────────────────

// Starts detection in the background. Progress arrives over the WebSocket
// (elements.started, elements.done) and in `detection` of GET /api/elements.
router.post("/detect", authenticateToken, async (req, res) => {
  try {
    const maxPlanes = req.body?.maxPlanes === undefined ? undefined : Number(req.body.maxPlanes);
    if (maxPlanes !== undefined && !(Number.isInteger(maxPlanes) && maxPlanes >= 1 && maxPlanes <= 100)) {
      return res.status(400).json({ error: "maxPlanes must be a whole number from 1 to 100" });
    }
    const scan = await findOwnedScan(String(req.body?.scanId || ""), (req as any).user.userId);
    if (!scan) return res.status(404).json({ error: "Scan not found" });

    const jobId = await startElementDetection(scan, { maxPlanes });
    if (!jobId) return res.status(409).json({ error: "Element detection is already running for this scan" });
    res.json({ id: jobId, status: "processing" });
  } catch (e: any) {
    console.error("POST /api/elements/detect error:", e);
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// All elements of one scan, plus the state of its latest detection job (null = never run).
router.get("/", authenticateToken, async (req, res) => {
  try {
    const scan = await findOwnedScan(String(req.query.scanId || ""), (req as any).user.userId);
    if (!scan) return res.status(404).json({ error: "Scan not found" });

    const scanId = String(scan._id);
    const elements = await StructuralElementModel.find({ scanId }).sort({ areaM2: -1 }).lean();
    res.json({ scanId, detection: scan.elementDetection ?? null, elements: elements.map(toResponse) });
  } catch (e: any) {
    console.error("GET /api/elements error:", e);
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// ── Gantt chart ──────────────────────────────────────────────────────────────

// Confirmed elements of ONE scan. Elements of different scans are never mixed: the
// same wall appears in every scan of the room and would be counted several times.
//
// Default scan: the latest one with nothing left to review. If there is none yet, the
// latest with at least one confirmed element, returned with reviewComplete: false.
// Pass scanId to read a specific scan instead.
router.get("/confirmed", authenticateToken, async (req, res) => {
  try {
    const projectId = String(req.query.projectId || "");
    const requestedScanId = req.query.scanId ? String(req.query.scanId) : undefined;
    if (!(await ownsProject(projectId, (req as any).user.userId))) {
      return res.status(404).json({ error: "Project not found" });
    }

    const [scans, counts] = await Promise.all([
      ScanModel.find({ projectId }).lean(),
      StructuralElementModel.aggregate<{ _id: string; pending: number; confirmed: number }>([
        { $match: { projectId } },
        {
          $group: {
            _id: "$scanId",
            pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
            confirmed: { $sum: { $cond: [{ $eq: ["$status", "confirmed"] }, 1, 0] } },
          },
        },
      ]),
    ]);
    const countByScan = new Map(counts.map((c) => [c._id, c]));

    // capturedAtISO is entered by the user, so fall back to the upload time if it isn't a date.
    const capturedAt = (s: (typeof scans)[number]) => Date.parse(s.capturedAtISO) || Date.parse(s.uploadedAtISO) || 0;
    const reviewed = scans
      .sort((a, b) => capturedAt(b) - capturedAt(a) || b.uploadedAtISO.localeCompare(a.uploadedAtISO))
      .filter((s) => (countByScan.get(String(s._id))?.confirmed ?? 0) > 0);

    const scan = requestedScanId
      ? scans.find((s) => String(s._id) === requestedScanId)
      : reviewed.find((s) => countByScan.get(String(s._id))!.pending === 0) ?? reviewed[0];
    if (requestedScanId && !scan) return res.status(404).json({ error: "Scan not found" });

    const totals = {
      wall: { count: 0, areaM2: 0 },
      floor: { count: 0, areaM2: 0 },
      ceiling: { count: 0, areaM2: 0 },
    };
    if (!scan) {
      return res.json({ projectId, scan: null, reviewComplete: false, pendingCount: 0, totals, elements: [] });
    }

    const scanId = String(scan._id);
    const elements = await StructuralElementModel.find({ scanId, status: "confirmed" }).sort({ areaM2: -1 }).lean();
    for (const e of elements) {
      if (e.label === "unknown") continue; // can't be confirmed; narrows the type
      totals[e.label].count += 1;
      totals[e.label].areaM2 += e.areaM2;
    }
    for (const t of Object.values(totals)) t.areaM2 = Math.round(t.areaM2 * 1000) / 1000;
    const count = countByScan.get(scanId);
    res.json({
      projectId,
      scan: { id: scanId, name: scan.name, capturedAtISO: scan.capturedAtISO },
      reviewComplete: !!count && count.pending === 0,
      pendingCount: count?.pending ?? 0,
      totals,
      elements: elements.map(toResponse),
    });
  } catch (e: any) {
    console.error("GET /api/elements/confirmed error:", e);
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// ── Review ───────────────────────────────────────────────────────────────────

// Confirms every pending element the detector was sure about. Flagged ones are left alone.
router.post("/confirm-high-confidence", authenticateToken, async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const scan = await findOwnedScan(String(req.body?.scanId || ""), userId);
    if (!scan) return res.status(404).json({ error: "Scan not found" });

    const scanId = String(scan._id);
    const result = await StructuralElementModel.updateMany(
      { scanId, status: "pending", needsReview: false },
      { $set: { status: "confirmed", reviewedAtISO: new Date().toISOString(), reviewedBy: userId } }
    );
    if (result.modifiedCount) publish(scan.projectId, { type: "elements.updated", scanId });
    res.json({ confirmedCount: result.modifiedCount });
  } catch (e: any) {
    console.error("POST /api/elements/confirm-high-confidence error:", e);
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// Body: { action: "confirm" | "relabel" | "decline" | "undo", label? }
//   confirm  the detected label is right
//   relabel  it is a structural element, but a different one (label required)
//   decline  it is not a structural element
//   undo     back to pending
// Every action starts from the detected label, so an earlier decision can be changed directly.
router.patch("/:id", authenticateToken, async (req, res) => {
  try {
    const id = String(req.params.id);
    const userId = (req as any).user.userId;
    const element = mongoose.isObjectIdOrHexString(id) ? await StructuralElementModel.findById(id).lean() : null;
    if (!element || !(await ownsProject(element.projectId, userId))) {
      return res.status(404).json({ error: "Element not found" });
    }

    const review = { label: element.detectedLabel, reviewedAtISO: new Date().toISOString(), reviewedBy: userId };
    let update: mongoose.UpdateQuery<StructuralElementDoc>;
    switch (req.body?.action) {
      case "confirm":
        if (element.detectedLabel === "unknown") {
          return res.status(400).json({ error: "An unknown element can't be confirmed. Relabel or decline it." });
        }
        update = { $set: { ...review, status: "confirmed" } };
        break;
      case "relabel": {
        const label = req.body?.label;
        if (label !== "wall" && label !== "floor" && label !== "ceiling") {
          return res.status(400).json({ error: "label must be wall, floor or ceiling" });
        }
        update = { $set: { ...review, status: "confirmed", label } };
        break;
      }
      case "decline":
        update = { $set: { ...review, status: "declined" } };
        break;
      case "undo":
        update = {
          $set: { status: "pending", label: element.detectedLabel },
          $unset: { reviewedAtISO: 1, reviewedBy: 1 },
        };
        break;
      default:
        return res.status(400).json({ error: "action must be confirm, relabel, decline or undo" });
    }

    const updated = await StructuralElementModel.findByIdAndUpdate(id, update, { new: true }).lean();
    // Replaced by a detection re-run since it was loaded above.
    if (!updated) return res.status(404).json({ error: "Element not found" });

    publish(updated.projectId, { type: "elements.updated", scanId: updated.scanId, elementId: id });
    res.json(toResponse(updated));
  } catch (e: any) {
    console.error("PATCH /api/elements/:id error:", e);
    res.status(500).json({ error: String(e?.message || e) });
  }
});
