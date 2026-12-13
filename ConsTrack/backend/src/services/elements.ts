// Structural element detection job: start, run in the background, store results, recover after a restart.
import fs from "fs";
import crypto from "crypto";
import { ScanModel, StructuralElementModel, type StructuralElementDoc } from "../models.js";
import { publish } from "../realtime.js";
import { runPythonDetectElements, DEFAULT_TIMEOUT_MS } from "./python.js";

// A job still "processing" after this long can't be alive: Python is killed at
// DEFAULT_TIMEOUT_MS. Covers a job whose final database write failed.
const STALE_AFTER_MS = DEFAULT_TIMEOUT_MS + 60_000;

type Geometry = Pick<StructuralElementDoc, "planeEquation" | "centroid" | "bboxMin" | "bboxMax">;

/**
 * Claim the scan and start detection in the background.
 * Returns the job id, or null if detection is already running on this scan.
 */
export async function startElementDetection(
  scan: { _id: unknown; projectId: string; filePath: string },
  opts: { maxPlanes?: number } = {}
): Promise<string | null> {
  const scanId = String(scan._id);
  const jobId = crypto.randomUUID();

  // One atomic update both checks for a running job and claims the scan, so two
  // simultaneous requests can't both start. ISO strings compare chronologically.
  const claimed = await ScanModel.findOneAndUpdate(
    {
      _id: scanId,
      $or: [
        { "elementDetection.status": { $ne: "processing" } },
        { "elementDetection.startedAtISO": { $lt: new Date(Date.now() - STALE_AFTER_MS).toISOString() } },
      ],
    },
    { $set: { elementDetection: { jobId, status: "processing", startedAtISO: new Date().toISOString() } } }
  ).lean();
  if (!claimed) return null;

  publish(scan.projectId, { type: "elements.started", scanId, jobId, status: "processing" });
  void runJob(scanId, scan.projectId, scan.filePath, jobId, opts); // fire-and-forget; never rejects
  return jobId;
}

async function runJob(
  scanId: string,
  projectId: string,
  filePath: string,
  jobId: string,
  opts: { maxPlanes?: number }
): Promise<void> {
  try {
    if (!fs.existsSync(filePath)) throw new Error("Scan file not found on disk");
    const result = await runPythonDetectElements(filePath, opts);

    // The scan may have been deleted while Python was running.
    const stillOurs = await ScanModel.exists({ _id: scanId, "elementDetection.jobId": jobId });
    if (!stillOurs) return;

    const detectedAtISO = new Date().toISOString();
    await saveElements(
      scanId,
      jobId,
      result.elements.map(({ label, wallThicknessM, ...detected }) => ({
        ...detected,
        projectId,
        scanId,
        detectionJobId: jobId,
        detectedAtISO,
        detectedLabel: label,
        wallThicknessM: wallThicknessM ?? undefined,
        status: "pending" as const,
        label,
      }))
    );

    const finished = await ScanModel.updateOne(
      { _id: scanId, "elementDetection.jobId": jobId },
      {
        $set: {
          "elementDetection.status": "done",
          "elementDetection.finishedAtISO": new Date().toISOString(),
          "elementDetection.planeLimitReached": result.planeLimitReached,
        },
      }
    );
    if (finished.matchedCount === 0) {
      // Scan deleted between the check above and here: don't leave orphans behind.
      await StructuralElementModel.deleteMany({ detectionJobId: jobId });
      return;
    }
    publish(projectId, { type: "elements.done", scanId, jobId, status: "done" });
  } catch (e: any) {
    const error = String(e?.message || e);
    console.error(`[elements] scan=${scanId} detection failed:`, error);
    try {
      await ScanModel.updateOne(
        { _id: scanId, "elementDetection.jobId": jobId },
        {
          $set: {
            "elementDetection.status": "failed",
            "elementDetection.finishedAtISO": new Date().toISOString(),
            "elementDetection.error": error,
          },
        }
      );
    } catch (dbErr) {
      // The job stays "processing" until STALE_AFTER_MS or the next restart frees it.
      console.error(`[elements] scan=${scanId} could not record the failure:`, dbErr);
    }
    publish(projectId, { type: "elements.done", scanId, jobId, status: "failed", error });
  }
}

/**
 * Replace the scan's unreviewed elements with a new detection result.
 * Reviewed (confirmed or declined) elements always stay, and a new detection of
 * the same surface is dropped so the user isn't asked about it again.
 *
 * The order matters, because a user can review an element while this runs. Once the
 * old pending elements are gone no more of them can become reviewed, so the list of
 * reviewed elements read after that point is complete.
 */
async function saveElements(scanId: string, jobId: string, detected: StructuralElementDoc[]): Promise<void> {
  try {
    const inserted = await StructuralElementModel.insertMany(detected);
    await StructuralElementModel.deleteMany({ scanId, status: "pending", detectionJobId: { $ne: jobId } });

    const reviewed = await StructuralElementModel.find({ scanId, detectionJobId: { $ne: jobId } }).lean();
    const duplicates = inserted.filter((el) => reviewed.some((r) => isSameSurface(el, r))).map((el) => el._id);
    if (duplicates.length) await StructuralElementModel.deleteMany({ _id: { $in: duplicates } });
  } catch (e) {
    await StructuralElementModel.deleteMany({ detectionJobId: jobId }).catch(() => { /* keep the original error */ });
    throw e;
  }
}

/**
 * True if `detected` is the surface the user already reviewed: nearly parallel
 * (< 15°), on the same plane (< 25 cm) and at least half covered by it.
 *
 * Coverage is measured on the new element only. Otherwise one small declined patch
 * of clutter would suppress the whole wall it is attached to.
 */
export function isSameSurface(detected: Geometry, reviewed: Geometry): boolean {
  const [a, b, c, d] = reviewed.planeEquation;
  const cosAngle = Math.abs(
    a * detected.planeEquation[0] + b * detected.planeEquation[1] + c * detected.planeEquation[2]
  );
  if (cosAngle < Math.cos((15 * Math.PI) / 180)) return false;

  const [x, y, z] = detected.centroid;
  if (Math.abs(a * x + b * y + c * z + d) > 0.25) return false;

  // Share of the new element's bounding box that lies inside the reviewed one.
  // The 10 cm margin gives flat boxes some thickness.
  const margin = 0.1;
  let share = 1;
  for (let i = 0; i < 3; i++) {
    const lo = detected.bboxMin[i] - margin;
    const hi = detected.bboxMax[i] + margin;
    const overlap = Math.min(hi, reviewed.bboxMax[i] + margin) - Math.max(lo, reviewed.bboxMin[i] - margin);
    share *= Math.max(0, overlap) / (hi - lo);
  }
  return share >= 0.5;
}

/**
 * Jobs run inside this process, so any job still "processing" at startup died with
 * the previous one. Mark it failed so the user can start again immediately.
 */
export async function failInterruptedDetections(): Promise<void> {
  const res = await ScanModel.updateMany(
    { "elementDetection.status": "processing" },
    {
      $set: {
        "elementDetection.status": "failed",
        "elementDetection.finishedAtISO": new Date().toISOString(),
        "elementDetection.error": "Interrupted by a server restart. Please run detection again.",
      },
    }
  );
  if (res.modifiedCount) console.log(`[elements] reset ${res.modifiedCount} interrupted detection job(s)`);
}
