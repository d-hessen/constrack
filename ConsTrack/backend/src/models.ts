import mongoose, { Schema } from "mongoose";
import type { ScheduleMilestone, SchedulePhase, ScheduleTask } from "./utils/schedule.js";
// ============================================================================
// Project Model
// ============================================================================

/**
 * Represents a construction project.
 * A project is the top-level container for all zones, scans, and runs.
 */
export type ProjectDoc = {
  name: string;
  createdAtISO: string;
  userId: string;
  description?: string;
  startDateISO?: string;
  targetFinishDateISO?: string;
  /** Total planned construction volume in m³ — used as the scope baseline for Task 4.3 metrics. */
  targetVolumeM3?: number;
};

const ProjectSchema = new Schema<ProjectDoc>(
  {
    name: { type: String, required: true },
    createdAtISO: { type: String, required: true },
    userId: { type: String, required: true, index: true },
    description: { type: String, required: false },
    startDateISO: { type: String, required: false },
    targetFinishDateISO: { type: String, required: false },
    targetVolumeM3: { type: Number, required: false },
  },
  { versionKey: false }
);

export const ProjectModel = mongoose.model<ProjectDoc>("Project", ProjectSchema);

// ============================================================================
// Zone Model
// ============================================================================

export type ZoneType = "site" | "floor" | "wing" | "zone";
/**
 * Represents a specific area within a project.
 * Zones are hierarchical: Site -> Building -> Floor -> Zone.
 */
export type ZoneDoc = {
  _id: string;
  projectId: string;
  name: string;
  type: ZoneType;
  parentId?: string;
  completionPct: number;
  createdAtISO: string;
  linkedScanIds: string[];
};

const ZoneSchema = new Schema<ZoneDoc>(
  {
    projectId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    type: { type: String, required: true },
    parentId: { type: String, required: false, index: true },
    completionPct: { type: Number, required: true, default: 0 },
    linkedScanIds: { type: [String], required: true, default: [] },
    createdAtISO: { type: String, required: true },
  },
  { versionKey: false }
);

export const ZoneModel = mongoose.model<ZoneDoc>("Zone", ZoneSchema);
// ============================================================================
// Run (Analysis) Model
// ============================================================================

/**
 * Represents a single metric for a specific zone calculated during a run.
 */
export type ScanDoc = {
  projectId: string;
  name: string;
  sizeBytes: number;
  capturedAtISO: string;
  uploadedAtISO: string;
  notes?: string;
  filePath: string;
  /** Latest structural element detection job for this scan. Absent = never run. */
  elementDetection?: ElementDetectionJob;
};

/** Job state only — the detected elements live in the StructuralElement collection. */
export type ElementDetectionJob = {
  jobId: string;
  status: "processing" | "done" | "failed";
  startedAtISO: string;
  finishedAtISO?: string;
  error?: string;
  /** True when the detector hit maxPlanes, i.e. the scan has surfaces it did not report. */
  planeLimitReached?: boolean;
};

const ElementDetectionJobSchema = new Schema<ElementDetectionJob>(
  {
    jobId: { type: String, required: true },
    status: { type: String, required: true },
    startedAtISO: { type: String, required: true },
    finishedAtISO: { type: String, required: false },
    error: { type: String, required: false },
    planeLimitReached: { type: Boolean, required: false },
  },
  { _id: false }
);

const ScanSchema = new Schema<ScanDoc>(
  {
    projectId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    capturedAtISO: { type: String, required: true },
    uploadedAtISO: { type: String, required: true },
    notes: { type: String, required: false },
    filePath: { type: String, required: true },
    elementDetection: { type: ElementDetectionJobSchema, required: false },
  },
  { versionKey: false }
);

export const ScanModel = mongoose.model<ScanDoc>("Scan", ScanSchema);

// ============================================================================
// Structural Element Model
// ============================================================================

export type ElementLabel = "wall" | "floor" | "ceiling" | "unknown";
export type ElementStatus = "pending" | "confirmed" | "declined";

/**
 * One wall, floor, ceiling or unknown surface found in a scan by element_detector.py.
 *
 * The detector's own output is immutable: Mongoose ignores any later write to it.
 * A user's review only changes `status`, `label` and the reviewed* fields, so the
 * original guess can always be compared with the human answer.
 *
 * All geometry is in the scan file's native frame, in metres.
 */
export type StructuralElementDoc = {
  projectId: string;
  scanId: string;

  // ── Detector output (immutable) ───────────────────────────────────────────
  /** Detection job that produced this element (ScanDoc.elementDetection.jobId). */
  detectionJobId: string;
  detectedAtISO: string;
  elementIndex: number;
  detectedLabel: ElementLabel;
  /** 0–100: a geometric score, not a calibrated probability. */
  confidence: number;
  /** The detector was unsure (confidence < 80 or label "unknown"). */
  needsReview: boolean;
  /** Score per label; they add up to 1. */
  scores: Record<ElementLabel, number>;
  /** Partial scores (0–1) behind the confidence. Keys depend on the orientation. */
  evidence: Record<string, number>;
  /** [a, b, c, d] with ax + by + cz + d = 0. */
  planeEquation: number[];
  normal: number[];
  centroid: number[];
  bboxMin: number[];
  bboxMax: number[];
  /** rotation: 3×3, row by row; its COLUMNS are the box axes. extent: full side lengths. */
  obb: { center: number[]; extent: number[]; rotation: number[][] };
  areaM2: number;
  pointCount: number;
  /** 2 = both faces of a wall were scanned and merged into this one element. */
  faceCount: number;
  wallThicknessM?: number;

  // ── User review ───────────────────────────────────────────────────────────
  status: ElementStatus;
  /** Current label: equals detectedLabel until a user relabels the element. */
  label: ElementLabel;
  reviewedAtISO?: string;
  /** User id of the reviewer. */
  reviewedBy?: string;
};

const StructuralElementSchema = new Schema<StructuralElementDoc>(
  {
    projectId: { type: String, required: true, immutable: true },
    scanId: { type: String, required: true, immutable: true, index: true },
    detectionJobId: { type: String, required: true, immutable: true },
    detectedAtISO: { type: String, required: true, immutable: true },
    elementIndex: { type: Number, required: true, immutable: true },
    detectedLabel: { type: String, required: true, immutable: true },
    confidence: { type: Number, required: true, immutable: true },
    needsReview: { type: Boolean, required: true, immutable: true },
    scores: { type: Schema.Types.Mixed, required: true, immutable: true },
    evidence: { type: Schema.Types.Mixed, required: true, immutable: true },
    planeEquation: { type: [Number], required: true, immutable: true },
    normal: { type: [Number], required: true, immutable: true },
    centroid: { type: [Number], required: true, immutable: true },
    bboxMin: { type: [Number], required: true, immutable: true },
    bboxMax: { type: [Number], required: true, immutable: true },
    obb: { type: Schema.Types.Mixed, required: true, immutable: true },
    areaM2: { type: Number, required: true, immutable: true },
    pointCount: { type: Number, required: true, immutable: true },
    faceCount: { type: Number, required: true, immutable: true },
    wallThicknessM: { type: Number, required: false, immutable: true },
    status: { type: String, required: true, default: "pending" },
    label: { type: String, required: true },
    reviewedAtISO: { type: String, required: false },
    reviewedBy: { type: String, required: false },
  },
  { versionKey: false }
);
StructuralElementSchema.index({ projectId: 1, status: 1 });

export const StructuralElementModel = mongoose.model<StructuralElementDoc>("StructuralElement", StructuralElementSchema);

// ============================================================================
// Run (Analysis) Model
// ============================================================================

/**
 * Represents a single metric for a specific zone calculated during a run.
 */
export type AreaMetric = {
  zoneId: string;
  progressPct: number;
  volumeChangeM3: number;
};
/**
 * Represents a comparison run between two scans (T1 and T2).
 * Stores the results of the volume analysis and progress estimation.
 */
export type RunDoc = {
  projectId: string;
  createdAtISO: string;
  t1ScanId: string;
  t2ScanId: string;
  status: "queued" | "processing" | "done" | "failed";
  error?: string;
  alignmentConfidence: "low" | "medium" | "high";
  volumeT1M3: number;
  volumeT2M3: number;
  volumeChangeM3: number;
  overallProgressPct: number;
  metricsByZone: AreaMetric[];
  forecastCompletionISO?: string;
  // ICP alignment metrics
  fitness?: number;
  rmseCm?: number;
  // Change detection results
  addedVolumeM3?: number;
  removedVolumeM3?: number;
  addedElementCount?: number;
  removedElementCount?: number;
  // ── Task 4.3 metrics ──────────────────────────────────────────────────────
  daysElapsed?: number;
  newConstructionM3?: number;
  netProgressM3?: number;
  progressRateM3PerDay?: number;
  grossRateM3PerDay?: number;
  completionPctDelta?: number;
  productivityIndex?: number;
  etaISO?: string;
  // ── Displacement provenance ───────────────────────────────────────────────
  volumeBasis?: "hull" | "obb" | "voxel";
  degenerateClusterCount?: number;
  /** Populated only when calcTask43Metrics threw — signals bad dates or missing scope. */
  task43Error?: string;
  /** Target/scope volume (m³) used as the Task 4.3 denominator for this run — copied from
   *  the request body or ProjectDoc.targetVolumeM3 at run-creation time (see runs.ts). */
  targetVolumeM3?: number;
};

const MetricSchema = new Schema<AreaMetric>(
  {
    zoneId: { type: String, required: true },
    progressPct: { type: Number, required: true },
    volumeChangeM3: { type: Number, required: true },
  },
  { _id: false }
);

const RunSchema = new Schema<RunDoc>(
  {
    projectId: { type: String, required: true, index: true },
    createdAtISO: { type: String, required: true },
    t1ScanId: { type: String, required: true },
    t2ScanId: { type: String, required: true },
    status: { type: String, required: true, index: true },
    error: { type: String, required: false },
    alignmentConfidence: { type: String, required: true },
    volumeT1M3: { type: Number, required: true, default: 0 },
    volumeT2M3: { type: Number, required: true, default: 0 },
    volumeChangeM3: { type: Number, required: true, default: 0 },
    overallProgressPct: { type: Number, required: true, default: 0 },
    metricsByZone: { type: [MetricSchema], required: true, default: [] },
    forecastCompletionISO: { type: String, required: false },
    fitness: { type: Number, required: false },
    rmseCm: { type: Number, required: false },
    addedVolumeM3: { type: Number, required: false },
    removedVolumeM3: { type: Number, required: false },
    addedElementCount: { type: Number, required: false },
    removedElementCount: { type: Number, required: false },
    // Task 4.3
    daysElapsed: { type: Number, required: false },
    newConstructionM3: { type: Number, required: false },
    netProgressM3: { type: Number, required: false },
    progressRateM3PerDay: { type: Number, required: false },
    grossRateM3PerDay: { type: Number, required: false },
    completionPctDelta: { type: Number, required: false },
    productivityIndex: { type: Number, required: false },
    etaISO: { type: String, required: false },
    // Displacement provenance
    volumeBasis: { type: String, required: false },
    degenerateClusterCount: { type: Number, required: false },
    task43Error: { type: String, required: false },
    targetVolumeM3: { type: Number, required: false },
  },
  { versionKey: false }
);

export const RunModel = mongoose.model<RunDoc>("Run", RunSchema);

// ============================================================================
// Schedule (Gantt) Model
// ============================================================================

/**
 * The planned Gantt schedule of a project: one per project, replaced on each import.
 * Weeks are counted from ProjectDoc.startDateISO (week 1 = its first 7 days).
 * Field meanings and the validation rules live in utils/schedule.ts.
 */
export type ScheduleDoc = {
  projectId: string;
  importedAtISO: string;
  importedBy: string;
  name: string;
  nameEn?: string;
  source?: string;
  phases: SchedulePhase[];
  tasks: ScheduleTask[];
  milestones: ScheduleMilestone[];
};

const ScheduleTaskSchema = new Schema<ScheduleTask>(
  {
    id: { type: String, required: true },
    code: { type: String, required: false },
    phase: { type: String, required: false },
    name: { type: String, required: true },
    nameEn: { type: String, required: false },
    startWeek: { type: Number, required: true },
    endWeek: { type: Number, required: true },
    durationWeeks: { type: Number, required: true },
    dependsOn: { type: [String], required: true, default: [] },
    dependencyNote: { type: String, required: false },
    critical: { type: Boolean, required: true, default: false },
    trades: { type: [String], required: true, default: [] },
    floor: { type: Number, required: false },
    scanSignal: { type: String, required: true },
  },
  { _id: false }
);

const ScheduleSchema = new Schema<ScheduleDoc>(
  {
    projectId: { type: String, required: true, unique: true },
    importedAtISO: { type: String, required: true },
    importedBy: { type: String, required: true },
    name: { type: String, required: true },
    nameEn: { type: String, required: false },
    source: { type: String, required: false },
    phases: {
      type: [new Schema<SchedulePhase>({ id: String, code: String, name: String, nameEn: String }, { _id: false })],
      default: [],
    },
    tasks: { type: [ScheduleTaskSchema], required: true },
    milestones: {
      type: [
        new Schema<ScheduleMilestone>(
          { id: String, name: String, nameEn: String, week: Number, closingCondition: String },
          { _id: false }
        ),
      ],
      default: [],
    },
  },
  { versionKey: false }
);

export const ScheduleModel = mongoose.model<ScheduleDoc>("Schedule", ScheduleSchema);

// ============================================================================
// Report Model
// ============================================================================

/**
 * Represents a generated report (PDF/XLSX) derived from a Run.
 */
export type ReportDoc = {
  projectId: string;
  runId: string;
  createdAtISO: string;
  pdfPath: string;
  xlsxPath: string;
};

const ReportSchema = new Schema<ReportDoc>(
  {
    projectId: { type: String, required: true, index: true },
    runId: { type: String, required: true, index: true },
    createdAtISO: { type: String, required: true },
    pdfPath: { type: String, required: true },
    xlsxPath: { type: String, required: true },
  },
  { versionKey: false }
);

export const ReportModel = mongoose.model<ReportDoc>("Report", ReportSchema);
// ============================================================================
// User Model
// ============================================================================

/**
 * Represents a registered user of the application.
 */
export type UserDoc = {
  name: string;
  email: string;
  username: string;
  passwordHash: string;
  createdAtISO: string;
  resetToken?: string;
  resetTokenExpiry?: string;
};

const UserSchema = new Schema<UserDoc>(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    username: { type: String, required: true, unique: true },
    passwordHash: { type: String, required: true },
    createdAtISO: { type: String, required: true },
    resetToken: { type: String, required: false },
    resetTokenExpiry: { type: String, required: false },
  },
  { versionKey: false }
);

export const UserModel = mongoose.model<UserDoc>("User", UserSchema);