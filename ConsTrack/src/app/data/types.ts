// Shared TypeScript types for the ConsTrack frontend data layer.
export type ScanId = string;
export type AreaId = string;
export type RunId = string;

export type Scan = {
  id: ScanId;
  name: string;
  sizeBytes: number;
  capturedAtISO: string; // user-provided
  uploadedAtISO: string;
  notes?: string;
};

export type AreaNode = {
  id: AreaId;
  name: string;
  type: "site" | "floor" | "wing" | "zone";
  parentId?: AreaId;
  completionPct?: number; // 0..100 (mainly for zones)
  linkedScanIds?: ScanId[];
};

export type AreaMetric = {
  areaId: AreaId;
  progressPct: number; // 0..100
  volumeChangeM3: number;
  areaChangeM2: number;
  workRatePerDay: number;
  deviationDays: number;
};

// A detected object relocation — same physical element, different position between scans.
export type DisplacementEvent = {
  fromClusterId: number;
  toClusterId: number;
  fromCentroid: [number, number, number];
  toCentroid: [number, number, number];
  displacementM: number;
  volumeM3: number;
};

export type ComparisonRun = {
  id: RunId;
  createdAtISO: string;
  t1ScanId: ScanId;
  t2ScanId: ScanId;
  status?: "queued" | "processing" | "done" | "failed";
  error?: string;
  alignmentConfidence: "low" | "medium" | "high";
  forecastCompletionISO: string;
  overallProgressPct: number;
  volumeT1M3?: number;
  volumeT2M3?: number;
  volumeChangeM3?: number;
  metricsByArea: AreaMetric[];
  // Full pipeline results
  fitness?: number;
  rmseCm?: number;
  addedVolumeM3?: number;
  removedVolumeM3?: number;
  addedElementCount?: number;
  removedElementCount?: number;
  // Task 4.3 fields (all optional — older runs won't have them)
  daysElapsed?: number;
  newConstructionM3?: number;
  demolitionM3?: number;
  netProgressM3?: number;
  displacementM3?: number;
  progressRateM3PerDay?: number;
  grossRateM3PerDay?: number;
  completionPctDelta?: number;
  productivityIndex?: number;
  etaISO?: string;
  targetVolumeM3?: number;
  volumeBasis?: "hull" | "obb" | "voxel";
  degenerateClusterCount?: number;
  task43Error?: string;
  displacementEvents?: DisplacementEvent[];
};

// ── Structural elements: detected in a scan, then reviewed by a user ──────────
export type ElementLabel = "wall" | "floor" | "ceiling" | "unknown";
/** "unknown" can't be confirmed, so it is never a valid answer from the user. */
export type KnownElementLabel = Exclude<ElementLabel, "unknown">;
export type ElementStatus = "pending" | "confirmed" | "declined";

export type StructuralElement = {
  id: string;
  projectId: string;
  scanId: ScanId;
  // The detector's answer. Never changes, whatever the user decides.
  detectedLabel: ElementLabel;
  confidence: number; // 0..100
  needsReview: boolean; // flagged by the detector as uncertain
  scores: Record<ElementLabel, number>; // 0..1, sum to 1
  evidence: Record<string, number>; // 0..1 each, see element_detector.py
  areaM2: number;
  faceCount: number; // 2 = wall scanned from both sides
  wallThicknessM?: number;
  /** Oriented box in the scan file's own coordinates. The COLUMNS of rotation are the box axes. */
  obb: { center: number[]; extent: number[]; rotation: number[][] };
  // The user's answer
  status: ElementStatus;
  label: ElementLabel; // same as detectedLabel unless relabeled
  reviewedAtISO?: string;
};

export type ElementDetection = {
  jobId: string;
  status: "processing" | "done" | "failed";
  startedAtISO: string;
  finishedAtISO?: string;
  error?: string;
  planeLimitReached?: boolean;
};

export type ElementReview =
  | { action: "confirm" | "decline" | "undo" }
  | { action: "relabel"; label: KnownElementLabel };

/** Confirmed elements of one scan, for the Gantt chart. */
export type ConfirmedElements = {
  projectId: string;
  scan: { id: ScanId; name: string; capturedAtISO: string } | null;
  reviewComplete: boolean; // false = some elements of this scan are still unreviewed
  pendingCount: number;
  totals: Record<KnownElementLabel, { count: number; areaM2: number }>;
  elements: StructuralElement[];
};

export type AppData = {
  projectId?: string;
  scans: Scan[];
  selectedT1?: ScanId;
  selectedT2?: ScanId;
  areas: AreaNode[];
  runs: ComparisonRun[];
};

export type ScheduleTask = {
  id: string;
  providerId: string;
  name: string;
  start: string;
  finish: string;
  progressPct: number;
  owner: string;
  critical: boolean;
};

export type WorkDiaryEntry = {
  id: string;
  projectId: string;
  dateISO: string;
  crew: string;
  summary: string;
};

// ── Gantt schedule (planned work) ───────────────────────────────────────────
// Week 1 is the 7 days that start on the project's start date. See backend utils/schedule.ts.

/** How a task shows up when two scans are compared. */
export type ScanSignal = "add" | "remove" | "hidden" | "admin";

export type PlannedTask = {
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

export type PlannedMilestone = { id: string; name: string; nameEn?: string; week: number; closingCondition?: string };
export type SchedulePhase = { id: string; code?: string; name: string; nameEn?: string };

export type ProjectSchedule = {
  projectId: string;
  importedAtISO: string;
  name: string;
  nameEn?: string;
  source?: string;
  startDateISO: string | null;
  currentWeek: number | null;
  totalWeeks: number;
  weekDates: { fromISO: string; toISO: string } | null;
  phases: SchedulePhase[];
  tasks: PlannedTask[];
  milestones: PlannedMilestone[];
};

export type TaskState = "not_started" | "active" | "done";
export type SignalVerdict = "consistent" | "missing" | "unplanned" | "idle";

export type ScheduleCheckTask = Pick<PlannedTask, "id" | "code" | "name" | "nameEn" | "startWeek" | "endWeek" | "critical" | "floor" | "scanSignal"> & {
  plannedPctAtT1: number;
  plannedPctAtT2: number;
  plannedDeltaPct: number;
  stateAtT2: TaskState;
};

export type ScheduleCheck = {
  runId: string;
  projectId: string;
  t1Scan: { id: string; name: string };
  t2Scan: { id: string; name: string };
  startDateISO: string;
  t1: { dateISO: string; week: number };
  t2: { dateISO: string; week: number };
  daysBetweenScans: number;
  noiseFloorM3: number;
  tasksInWindow: ScheduleCheckTask[];
  activeAtT2: ScheduleCheckTask[];
  milestonesInWindow: PlannedMilestone[];
  plannedOverallPctAtT1: number;
  plannedOverallPctAtT2: number;
  signals: Record<"add" | "remove", { plannedTaskIds: string[]; detectedM3: number; verdict: SignalVerdict }>;
  notMeasurable: { hidden: string[]; admin: string[] };
  warnings: string[];
};
