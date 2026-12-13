#!/usr/bin/env python3
"""
Detects structural elements (wall / floor / ceiling / unknown) in ONE scan and
gives each a confidence score, so a user can confirm or relabel them in the 3D
viewer.

Pipeline
--------
    1. Load the scan and downsample it to one point per `voxel` cell.
    2. Estimate surface normals and split points by orientation.
    3. Extract planes one at a time, largest first (seeded RANSAC).
    4. Split each plane into physically separate patches (DBSCAN).
    5. Merge patches that are the same element: noise layers of one surface, and
       the two opposite faces of one wall.
    6. Score every element against all four classes.

CLI (called by python.ts via child_process.spawn):
    python element_detector.py \
        --scan /path/scan.ply       any format volume_diff.py can load
        [--voxel       0.05]        working resolution in metres
        [--up_axis     z]           vertical axis of the scan: z or y
        [--max_planes  15]          maximum number of planes to extract
        [--min_points  150]         smallest patch to keep (downsampled points)
        [--dist_thresh 0.04]        max point-to-plane distance in metres
        [--seed        42]          same seed + same file = same result

Stdout  -> single JSON object (read by Node.js).
Stderr  -> progress log.

All coordinates in the output are in the scan's NATIVE frame: the same frame as
the file on disk, before the viewer centres, scales and rotates it.
"""

import argparse
import json
import logging
import os
import sys
import time

import numpy as np
import open3d as o3d
from scipy import ndimage
from scipy.spatial import ConvexHull, QhullError

# Open3D's C++ logger writes to STDOUT, which is reserved for the JSON payload.
o3d.utility.set_verbosity_level(o3d.utility.VerbosityLevel.Error)

# All progress / warnings to stderr; stdout is reserved for JSON
logging.basicConfig(
    stream=sys.stderr,
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger(__name__)

# Reuse multi-format loader from volume_diff.py
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from volume_diff import _load_point_cloud  # noqa: E402

LABELS = ("wall", "floor", "ceiling", "unknown")

# Below this confidence (0-100) the user is asked to verify the element.
REVIEW_THRESHOLD = 80.0

# A normal within this angle of vertical = horizontal surface; within this angle
# of horizontal = vertical surface; anything in between is oblique.
ORIENTATION_TOLERANCE_DEG = 25.0

# A point joins a plane only if its own normal agrees with the plane's normal.
# Stops a plane from "slicing" through surfaces it merely crosses.
NORMAL_AGREEMENT_DEG = 30.0

# RANSAC: random hypotheses per plane, points used to score them, and how many of
# the best hypotheses are refined on the full data.
RANSAC_HYPOTHESES = 400
RANSAC_SCORE_POINTS = 15_000
RANSAC_REFINE_TOP = 12

# Merging patches (see merge_patches). Distances are between parallel patches.
SAME_SURFACE_M = 0.08           # closer than this: always one surface
WALL_LAYER_MAX_M = 0.25         # one-sided: up to this, a layer of the wall behind it
WALL_MAX_THICKNESS_M = 0.45     # two-sided: up to this, the two faces of one wall
PARALLEL_TOLERANCE_DEG = 10.0
SAME_SURFACE_TOLERANCE_DEG = 15.0
# Share of the smaller patch that must lie opposite the larger one.
OVERLAP_MIN = 0.5
# Points beyond the emptier side / points beyond the fuller side. In the sample
# scans real two-sided walls score 0.49-0.99 and walls behind furniture 0-0.37.
BOTH_SIDES_MIN_RATIO = 0.4

# Smallest floor-to-ceiling distance that counts as a storey.
MIN_STOREY_HEIGHT_M = 1.8


# Geometry helpers

def fit_plane(pts: np.ndarray) -> tuple[np.ndarray, float]:
    """Least-squares plane through pts. Returns (unit normal n, offset s) with n.p = s."""
    centre = pts.mean(axis=0)
    centred = pts - centre
    _, vecs = np.linalg.eigh(centred.T @ centred)
    n = vecs[:, 0]
    return n, float(n @ centre)


def angle_deg(a: np.ndarray, b: np.ndarray) -> float:
    """Unsigned angle between two directions, 0-90 degrees (sign of either is ignored)."""
    return float(np.degrees(np.arccos(np.clip(abs(float(a @ b)), 0.0, 1.0))))


def plane_basis(n: np.ndarray, up: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """
    Two in-plane axes (u, v) such that (u, v, n) is right-handed. v is the
    steepest "up" direction inside the plane, so a wall gets u = along the wall
    and v = up the wall.
    """
    v = up - (up @ n) * n
    if np.linalg.norm(v) < 0.2:                     # horizontal plane: no "up" in it
        axis = np.eye(3)[int(np.argmin(np.abs(n)))]
        v = axis - (axis @ n) * n
    v /= np.linalg.norm(v)
    return np.cross(v, n), v


def min_area_rotation(uv: np.ndarray) -> float:
    """Angle (radians) of the smallest rectangle enclosing the 2-D points."""
    try:
        hull = uv[ConvexHull(uv).vertices]
    except QhullError:
        return 0.0
    edges = np.roll(hull, -1, axis=0) - hull
    best_angle, best_area = 0.0, np.inf
    for a in np.unique(np.round(np.arctan2(edges[:, 1], edges[:, 0]) % (np.pi / 2), 6)):
        c, s = np.cos(a), np.sin(a)
        area = float(np.prod(np.ptp(hull @ np.array([[c, -s], [s, c]]), axis=0)))
        if area < best_area:
            best_angle, best_area = float(a), area
    return best_angle


def occupancy(uv: np.ndarray, cell: float, origin: np.ndarray, shape: tuple) -> np.ndarray:
    """2-D boolean grid: True where a cell contains at least one point."""
    grid = np.zeros(shape, dtype=bool)
    ij = np.floor((uv - origin) / cell).astype(int)
    grid[ij[:, 0], ij[:, 1]] = True
    return grid


def covered_area(uv: np.ndarray, cell: float) -> float:
    """
    Surface area actually covered by points. Small gaps (up to ~4 cells) are
    filled; larger openings such as windows and doors are left out.
    """
    pad = 3
    origin = uv.min(axis=0) - pad * cell
    shape = tuple(np.ceil(np.ptp(uv, axis=0) / cell).astype(int) + 2 * pad + 1)
    grid = occupancy(uv, cell, origin, shape)
    closed = ndimage.binary_closing(grid, structure=np.ones((3, 3)), iterations=2)
    return float(closed.sum()) * cell * cell


def overlap_ratio(uv_a: np.ndarray, uv_b: np.ndarray, cell: float) -> float:
    """Share of the smaller patch's footprint that coincides with the other's."""
    pad = 2
    lo = np.minimum(uv_a.min(axis=0), uv_b.min(axis=0)) - pad * cell
    hi = np.maximum(uv_a.max(axis=0), uv_b.max(axis=0))
    shape = tuple(np.ceil((hi - lo) / cell).astype(int) + pad + 1)
    a, b = occupancy(uv_a, cell, lo, shape), occupancy(uv_b, cell, lo, shape)
    if a.sum() > b.sum():
        a, b = b, a
    b = ndimage.binary_dilation(b, structure=np.ones((3, 3)))
    return float((a & b).sum()) / max(int(a.sum()), 1)


# Plane extraction (seeded iterative RANSAC)

def best_plane(pts: np.ndarray, nrm: np.ndarray, thresh: float, rng: np.random.Generator) -> np.ndarray:
    """
    Find the plane supported by the most points; returns the inlier indices.

    Classic RANSAC samples three points, and a small wall holding 5 % of the cloud
    is hit by all three only once in 8,000 tries. Here one point plus its normal
    already defines a plane, so that wall is hit once in 20 tries. The estimated
    normal is noisy, so the best hypotheses are refined by least squares with a
    shrinking distance threshold.
    """
    n_pts = len(pts)
    if n_pts < 3:
        return np.empty(0, dtype=int)
    cos_ok = np.cos(np.radians(NORMAL_AGREEMENT_DEG))

    hyp = rng.choice(n_pts, min(n_pts, RANSAC_HYPOTHESES), replace=False)
    sub = rng.choice(n_pts, min(n_pts, RANSAC_SCORE_POINTS), replace=False)
    offsets = np.einsum("ij,ij->i", nrm[hyp], pts[hyp])
    near = np.abs(pts[sub] @ nrm[hyp].T - offsets) < 2.5 * thresh
    agree = np.abs(nrm[sub] @ nrm[hyp].T) > cos_ok
    votes = (near & agree).sum(axis=0)

    best = np.empty(0, dtype=int)
    for h in np.argsort(-votes, kind="stable")[:RANSAC_REFINE_TOP]:
        n, s = nrm[hyp[h]], offsets[h]
        idx = np.empty(0, dtype=int)
        for t in (2.5 * thresh, 1.5 * thresh, thresh, thresh):
            idx = np.flatnonzero((np.abs(pts @ n - s) < t) & (np.abs(nrm @ n) > cos_ok))
            if len(idx) < 3:
                break
            n, s = fit_plane(pts[idx])
        if len(idx) > len(best):
            best = idx
    return best


def split_connected(pts: np.ndarray, eps: float, min_points: int) -> list[np.ndarray]:
    """Split coplanar points into physically separate patches; drops small ones."""
    pcd = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(pts))
    labels = np.asarray(pcd.cluster_dbscan(eps=eps, min_points=8, print_progress=False))
    groups = (np.flatnonzero(labels == k) for k in range(labels.max() + 1))
    return [g for g in groups if len(g) >= min_points]


def points_on_patch(
    pts: np.ndarray, patch: np.ndarray, others: np.ndarray, up: np.ndarray, voxel: float, thresh: float
) -> np.ndarray:
    """Indices from `others` that lie on the patch's plane and within ~3 voxels of its outline."""
    n, s = fit_plane(pts[patch])
    basis = np.column_stack(plane_basis(n, up))
    uv = pts[patch] @ basis
    pad = 4
    cell = voxel
    origin = uv.min(axis=0) - pad * cell
    shape = tuple(np.ceil(np.ptp(uv, axis=0) / cell).astype(int) + 2 * pad + 1)
    outline = ndimage.binary_dilation(occupancy(uv, cell, origin, shape), structure=np.ones((3, 3)), iterations=3)

    others = others[np.abs(pts[others] @ n - s) < thresh]
    ij = np.floor((pts[others] @ basis - origin) / cell).astype(int)
    inside = ((ij >= 0) & (ij < shape)).all(axis=1)
    others, ij = others[inside], ij[inside]
    return others[outline[ij[:, 0], ij[:, 1]]]


def extract_patches(
    pts: np.ndarray,
    nrm: np.ndarray,
    up: np.ndarray,
    voxel: float,
    thresh: float,
    max_planes: int,
    min_points: int,
    seed: int,
) -> tuple[list[np.ndarray], int, bool]:
    """
    Repeatedly take the largest remaining plane and split it into patches.

    Horizontal, vertical and oblique points are searched separately, then compete
    for the next slot by size.

    Where two surfaces meet, estimated normals are a blend of both, so the points
    along that edge fit neither surface. Left alone they come back later as long
    thin false elements. Each accepted patch therefore claims every free point that
    lies on its plane within its outline, whatever that point's normal says.

    Returns (point arrays, planes used, whether max_planes cut the search short).
    """
    rng = np.random.default_rng(seed)
    tilt = np.abs(nrm @ up)
    horizontal = tilt > np.cos(np.radians(ORIENTATION_TOLERANCE_DEG))
    vertical = tilt < np.sin(np.radians(ORIENTATION_TOLERANCE_DEG))
    groups = {
        "horizontal": horizontal,
        "vertical": vertical,
        "oblique": ~horizontal & ~vertical,
    }
    log.info("Orientation: %s", ", ".join(f"{k} {int(v.sum()):,}" for k, v in groups.items()))

    free = np.ones(len(pts), dtype=bool)

    def search(group: str) -> np.ndarray:
        idx = np.flatnonzero(groups[group] & free)
        return idx[best_plane(pts[idx], nrm[idx], thresh, rng)]

    candidate = {g: search(g) for g in groups}
    patches: list[np.ndarray] = []
    planes = 0
    while True:
        group = max(candidate, key=lambda g: len(candidate[g]))
        inliers = candidate[group]
        if len(inliers) < min_points:
            return patches, planes, False
        if planes >= max_planes:
            return patches, planes, True

        free[inliers] = False
        kept = [inliers[k] for k in split_connected(pts[inliers], eps=4.0 * voxel, min_points=min_points)]
        if kept:    # a plane made only of scattered crumbs does not use up a slot
            planes += 1
        for patch in kept:
            claimed = points_on_patch(pts, patch, np.flatnonzero(free), up, voxel, thresh)
            free[claimed] = False
            patches.append(pts[np.concatenate([patch, claimed])])

        candidate = {g: search(g) if g == group else c[free[c]] for g, c in candidate.items()}


# Merging patches into elements

def scanned_on_both_sides(
    pts: np.ndarray, face: np.ndarray, basis: np.ndarray, n: np.ndarray, s: float, gap: float
) -> bool:
    """
    True if there is scanned space beyond BOTH planes (n.p = s and n.p = s + gap),
    directly in front of `face`.

    Both faces of a wall can only be captured by scanning the rooms on both sides.
    If one side is (nearly) empty, the pair is really one wall face plus something
    in front of it.
    """
    uv, face_uv = pts @ basis, face @ basis
    facing = ((uv > face_uv.min(axis=0) - 0.2) & (uv < face_uv.max(axis=0) + 0.2)).all(axis=1)
    depth = (pts[facing] @ n - s) * np.sign(gap)
    behind_first = int(((depth < -0.15) & (depth > -1.0)).sum())
    behind_second = int(((depth > abs(gap) + 0.15) & (depth < abs(gap) + 1.0)).sum())
    return min(behind_first, behind_second) > BOTH_SIDES_MIN_RATIO * max(behind_first, behind_second)


def merge_patches(patches: list[np.ndarray], pts_all: np.ndarray, up: np.ndarray, voxel: float) -> list[dict]:
    """
    Turn patches into elements so that nothing is counted twice.

    Starting from the largest patch, absorb every smaller parallel patch that is
      - the same surface: < 8 cm away. Scanner noise and slightly bowed walls
        produce a second thin layer next to the main one;
      - the opposite face of the same wall: 8-45 cm away, lying opposite it, with
        scanned space on both sides; or
      - a layer on the wall: 8-25 cm in front of it with nothing scanned behind.
        Phone scans drift and often record one wall twice; curtains, radiators and
        wall panels look the same. None of these is a separate wall.

    Anything else, such as the front of a deep cupboard, stays a separate element.
    Horizontal patches are only merged as the same surface, because the two sides of
    a slab are different elements (a ceiling and the floor above it).
    """
    surfaces = []
    for pts in sorted(patches, key=len, reverse=True):
        n, s = fit_plane(pts)
        surfaces.append({"pts": pts, "n": n, "s": s, "rmse": float(np.sqrt(np.mean((pts @ n - s) ** 2)))})

    elements = []
    used: set[int] = set()
    for i, anchor in enumerate(surfaces):
        if i in used:
            continue
        used.add(i)
        n, s = anchor["n"], anchor["s"]
        basis = np.column_stack(plane_basis(n, up))
        is_wall = angle_deg(n, up) > 90.0 - ORIENTATION_TOLERANCE_DEG
        front, back, side = [anchor], [], 0.0

        for j in range(i + 1, len(surfaces)):
            other = surfaces[j]
            tilt = angle_deg(n, other["n"])
            if j in used or tilt > SAME_SURFACE_TOLERANCE_DEG:
                continue
            gap = float(np.median(other["pts"] @ n)) - s
            if abs(gap) > WALL_MAX_THICKNESS_M:
                continue
            overlap = overlap_ratio(anchor["pts"] @ basis, other["pts"] @ basis, 2.0 * voxel)

            if abs(gap) < SAME_SURFACE_M:
                if overlap < 0.2:
                    continue
                front.append(other)
            elif not is_wall or tilt > PARALLEL_TOLERANCE_DEG or overlap < OVERLAP_MIN:
                continue
            elif scanned_on_both_sides(pts_all, other["pts"], basis, n, s, gap):
                # All opposite faces must be on the same side of the anchor.
                if side * gap < 0:
                    continue
                side = gap
                back.append(other)
            elif abs(gap) < WALL_LAYER_MAX_M:
                front.append(other)
            else:
                continue
            used.add(j)

        weights = [len(f["pts"]) for f in front + back]
        element = {
            "pts": np.vstack([f["pts"] for f in front + back]),
            "n": n,
            "s": s,
            "rmse": float(np.average([f["rmse"] for f in front + back], weights=weights)),
            "faceCount": 2 if back else 1,
            "faceGapM": 0.0,
        }
        if back:
            # Use the plane halfway between the two faces as the wall's plane.
            gap = float(np.median(np.concatenate([f["pts"] @ n for f in back]))) - s
            element["s"] = s + gap / 2.0
            element["faceGapM"] = abs(gap)
        elements.append(element)
    return elements


# Measuring elements

def measure(el: dict, up: np.ndarray, interior: np.ndarray, voxel: float) -> None:
    """Add orientation, size, bounding boxes and covered area to an element."""
    pts, n, s = el["pts"], el["n"], el["s"]

    # Plane normals have no natural sign. Point them into the scanned space:
    # floors up, ceilings down, walls towards the room.
    if n @ interior < s:
        n, s = -n, -s

    u, v = plane_basis(n, up)
    if angle_deg(n, up) < 90.0 - ORIENTATION_TOLERANCE_DEG:
        a = min_area_rotation(pts @ np.column_stack((u, v)))
        u, v = np.cos(a) * u + np.sin(a) * v, -np.sin(a) * u + np.cos(a) * v

    axes = np.column_stack((u, v, n))
    local = pts @ axes
    lo, hi = local.min(axis=0), local.max(axis=0)
    centroid = pts.mean(axis=0)
    centroid = centroid + (s - centroid @ n) * n     # drop it onto the plane

    el.update({
        "n": n,
        "s": s,
        "centroid": centroid,
        "axes": axes,
        "obbCenter": axes @ ((lo + hi) / 2.0),
        "obbExtent": np.maximum(hi - lo, 0.02),      # keep the box thick enough to click
        "area": covered_area(local[:, :2], voxel),
        "tilt": angle_deg(n, up),
        "height": float(centroid @ up),
        "zMin": float((pts @ up).min()),
        "zMax": float((pts @ up).max()),
    })


def find_storeys(elements: list[dict], heights: np.ndarray) -> list[dict]:
    """
    Work out the floor and ceiling height of each storey from the large horizontal
    surfaces. Small ones (tables, steps, window sills) are ignored.

    Going upwards, the first large surface is a floor and the next one at least
    1.8 m higher is its ceiling; the one after that starts a new storey.
    Either height can be None if the scan does not include that surface.
    """
    levels: list[list[float]] = []     # [height, area]
    for el in sorted((e for e in elements if e["tilt"] < ORIENTATION_TOLERANCE_DEG), key=lambda e: e["height"]):
        if levels and el["height"] - levels[-1][0] < 0.25:
            h, a = levels[-1]
            total = a + el["area"]
            levels[-1] = [(h * a + el["height"] * el["area"]) / total, total]
        else:
            levels.append([el["height"], el["area"]])
    if not levels:
        return []

    biggest = max(a for _, a in levels)
    major = [h for h, a in levels if a >= 0.25 * biggest]

    # A single level with the scan hanging below it is a ceiling, not a floor.
    if len(major) == 1 and float(np.median(heights)) < major[0] - 0.25:
        return [{"floor": None, "ceiling": major[0]}]

    storeys: list[dict] = []
    for h in major:
        if not storeys or storeys[-1]["ceiling"] is not None:
            storeys.append({"floor": h, "ceiling": None})
        elif h - storeys[-1]["floor"] >= MIN_STOREY_HEIGHT_M:
            storeys[-1]["ceiling"] = h
    return storeys


# Classification

def weighted_geomean(parts: list[tuple[float, float]]) -> float:
    """Combine (value 0-1, weight) pairs. One very bad value drags the result down."""
    values = np.clip([p[0] for p in parts], 1e-4, 1.0)
    weights = np.array([p[1] for p in parts])
    return float(np.exp((weights * np.log(values)).sum() / weights.sum()))


def bell(x: float, width: float) -> float:
    """1 at x = 0, 0.37 at x = width, approaching 0 beyond."""
    return float(np.exp(-((x / width) ** 2)))


def classify(el: dict, storeys: list[dict], pts: np.ndarray, up: np.ndarray) -> None:
    """
    Score the element against all four classes; the scores sum to 1.

    Evidence, each between 0 and 1
    ------------------------------
    horizontal / vertical  how close the surface is to exactly level / plumb
    flatness               1 = perfectly flat, lower when points scatter
    size                   grows with area; ~0.63 at 1.5 m2, ~0.95 at 4.5 m2
    coverage               how much of the bounding rectangle is really there
    floorHeight            closeness to a storey's floor height
    ceilingHeight          closeness to a storey's ceiling height
    openAbove / openBelow  share of nearby points above / below the surface.
                           Nothing is scanned below a real floor or above a ceiling
    wallSpan               how much of the floor-to-ceiling height is covered

    Orientation is multiplied in at full strength: a vertical surface cannot be a
    floor however large it is. The rest is averaged (weighted geometric mean).
    "unknown" gets whatever the best class fails to explain.

    NOTE: this is a repeatable geometric score, not a statistically calibrated
    probability. 72 means "72 % of the evidence fits", not "right 72 % of the time".
    """
    horizontal = bell(el["tilt"], 12.0)
    vertical = bell(90.0 - el["tilt"], 12.0)
    flatness = bell(el["rmse"], 0.03)
    size = 1.0 - float(np.exp(-el["area"] / 1.5))
    coverage = min(1.0, el["area"] / float(np.prod(el["obbExtent"][:2])))

    floors = [s["floor"] for s in storeys if s["floor"] is not None]
    ceilings = [s["ceiling"] for s in storeys if s["ceiling"] is not None]
    floor_height = max((bell(el["height"] - h, 0.25) for h in floors), default=0.0)
    ceiling_height = max((bell(el["height"] - h, 0.25) for h in ceilings), default=0.0)

    # What lies within 1.5 m above / below the element's own footprint?
    local = pts @ el["axes"][:, :2]
    centre = el["obbCenter"] @ el["axes"][:, :2]
    nearby = (np.abs(local - centre) < el["obbExtent"][:2] / 2.0 + 0.3).all(axis=1)
    rel = pts[nearby] @ up - el["height"]
    above = int(((rel > 0.15) & (rel < 1.5)).sum())
    below = int(((rel < -0.15) & (rel > -1.5)).sum())
    open_above = above / (above + below) if above + below else 0.5

    # Floor-to-ceiling height of the storey this element is in.
    mid = (el["zMin"] + el["zMax"]) / 2.0
    storey_height = next(
        (s["ceiling"] - s["floor"] for s in storeys
         if s["floor"] is not None and s["ceiling"] is not None and s["floor"] <= mid <= s["ceiling"]),
        None,
    )
    if storey_height is None:       # no floor or ceiling in the scan: use its overall height
        z_lo, z_hi = np.percentile(pts @ up, (1, 99))
        storey_height = max(float(z_hi - z_lo), 0.5)
    wall_span = float(np.clip(((el["zMax"] - el["zMin"]) / storey_height - 0.2) / 0.65, 0.0, 1.0))

    match = {
        "wall": vertical * weighted_geomean([(wall_span, 0.4), (size, 0.2), (coverage, 0.2), (flatness, 0.2)]),
        "floor": horizontal * weighted_geomean([(floor_height, 0.4), (open_above, 0.25), (size, 0.2), (flatness, 0.15)]),
        "ceiling": horizontal * weighted_geomean([(ceiling_height, 0.4), (1.0 - open_above, 0.25), (size, 0.2), (flatness, 0.15)]),
    }
    match["unknown"] = 1.0 - max(match.values())

    total = sum(match.values())
    scores = {k: round(match[k] / total, 4) for k in LABELS}
    label = max(LABELS, key=lambda k: scores[k])
    # Put the rounding remainder on the winner so the scores add up to exactly 1.
    scores[label] = round(1.0 - sum(v for k, v in scores.items() if k != label), 4)

    el["label"] = label
    el["scores"] = scores
    el["confidence"] = round(scores[label] * 100.0, 1)
    evidence = {"flatness": flatness, "size": size, "coverage": coverage}
    if horizontal >= vertical:
        evidence.update(horizontal=horizontal, floorHeight=floor_height, ceilingHeight=ceiling_height,
                        openAbove=open_above, openBelow=1.0 - open_above)
    else:
        evidence.update(vertical=vertical, wallSpan=wall_span)
    el["evidence"] = {k: round(float(v), 3) for k, v in evidence.items()}


# PIPELINE ORCHESTRATOR

def to_json(el: dict, index: int, origin: np.ndarray) -> dict:
    """Convert an internal element to its output form, back in the native frame."""
    def vec(a, digits=4):
        return [round(float(x), digits) for x in a]

    return {
        "elementIndex": index,
        "label": el["label"],
        "confidence": el["confidence"],
        "needsReview": bool(el["confidence"] < REVIEW_THRESHOLD or el["label"] == "unknown"),
        "scores": el["scores"],
        "evidence": el["evidence"],
        # [a, b, c, d] with ax + by + cz + d = 0. Not rounded to 4 digits: in scans
        # with map coordinates (millions of metres) that would move the plane by metres.
        "planeEquation": vec([*el["n"], -(el["s"] + el["n"] @ origin)], 9),
        "normal": vec(el["n"], 6),
        "centroid": vec(el["centroid"] + origin),
        "bboxMin": vec(el["pts"].min(axis=0) + origin),
        "bboxMax": vec(el["pts"].max(axis=0) + origin),
        "obb": {
            "center": vec(el["obbCenter"] + origin),
            # Full side lengths along the box's own axes; the last one is thickness.
            "extent": vec(el["obbExtent"]),
            # 3x3, row by row. COLUMNS are the box axes: [along, up/across, normal].
            "rotation": [vec(row, 6) for row in el["axes"]],
        },
        "areaM2": round(el["area"], 3),
        "pointCount": len(el["pts"]),
        # 2 = both faces of a wall were scanned and merged into this element.
        "faceCount": el["faceCount"],
        # Distance between those faces; null when only one side was scanned.
        "wallThicknessM": round(el["faceGapM"], 3) if el["faceCount"] == 2 else None,
    }


def detect_elements(
    path: str,
    voxel: float = 0.05,
    up_axis: str = "z",
    max_planes: int = 15,
    min_points: int = 150,
    dist_thresh: float = 0.04,
    seed: int = 42,
) -> dict:
    """
    Run the full detection and return a JSON-ready dict.

    pointCount and min_points count DOWNSAMPLED points (one per voxel cell), so
    they do not depend on how dense the original scan is.
    """
    t_start = time.time()
    log.info("=== Element detection START ===")

    log.info("Loading: %s", path)
    pcd = _load_point_cloud(path)
    pcd.remove_non_finite_points()
    raw_count = len(pcd.points)
    if raw_count == 0:
        raise ValueError(f"Empty point cloud - corrupt or wrong path: {path}")

    down = pcd.voxel_down_sample(voxel)
    log.info("Downsample (%.0f cm voxel): %s -> %s pts", voxel * 100, f"{raw_count:,}", f"{len(down.points):,}")

    # Work near (0,0,0) to keep precision in scans with large map coordinates;
    # to_json() adds the origin back.
    pts = np.asarray(down.points)
    origin = pts.mean(axis=0)
    pts = pts - origin
    down = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(pts))
    down.estimate_normals(o3d.geometry.KDTreeSearchParamHybrid(radius=3.0 * voxel, max_nn=30))
    nrm = np.asarray(down.normals)
    up = np.array([0.0, 0.0, 1.0] if up_axis == "z" else [0.0, 1.0, 0.0])

    patches, planes, limit_reached = extract_patches(
        pts, nrm, up, voxel, dist_thresh, max_planes, min_points, seed
    )
    log.info("Planes: %d -> %d separate patches", planes, len(patches))
    if limit_reached:
        log.warning("Stopped at --max_planes %d with surfaces left over. Raise it to find more.", max_planes)

    elements = merge_patches(patches, pts, up, voxel)
    # The origin is the mean of all points, i.e. (0,0,0) is inside the scanned space.
    interior = np.zeros(3)
    for el in elements:
        measure(el, up, interior, voxel)

    storeys = find_storeys(elements, pts @ up)
    for el in elements:
        classify(el, storeys, pts, up)
    elements.sort(key=lambda e: e["area"], reverse=True)

    up_offset = float(origin @ up)
    result = {
        "elements": [to_json(el, i, origin) for i, el in enumerate(elements)],
        "elementCount": len(elements),
        "countsByLabel": {k: sum(e["label"] == k for e in elements) for k in LABELS},
        "storeys": [
            {k: None if v is None else round(v + up_offset, 3) for k, v in s.items()} for s in storeys
        ],
        "rawPointCount": raw_count,
        "sampledPointCount": len(pts),
        "planeCount": planes,
        "planeLimitReached": limit_reached,
        "params": {
            "voxel": voxel, "upAxis": up_axis, "maxPlanes": max_planes,
            "minPoints": min_points, "distThresh": dist_thresh, "seed": seed,
        },
    }
    result["needsReviewCount"] = sum(e["needsReview"] for e in result["elements"])
    result["elapsedS"] = round(time.time() - t_start, 2)

    for e in result["elements"]:
        log.info(
            "  #%-2d %-8s %5.1f%%  %7.2f m2%s%s",
            e["elementIndex"], e["label"], e["confidence"], e["areaM2"],
            f"  2 faces, {e['wallThicknessM'] * 100:.0f} cm apart" if e["faceCount"] == 2 else "",
            "  [review]" if e["needsReview"] else "",
        )
    log.info("=== Element detection DONE (%.1f s): %d elements ===", result["elapsedS"], len(elements))
    return result


# CLI  -  called by python.ts via child_process.spawn

def main() -> int:
    ap = argparse.ArgumentParser(description="Detect and classify structural elements in a point cloud scan.")
    ap.add_argument("--scan",        required=True,                         help="Path to the scan (.ply / .las / .laz / .e57)")
    ap.add_argument("--voxel",       type=float, default=0.05,              help="Voxel size in metres (default 0.05)")
    ap.add_argument("--up_axis",     choices=["z", "y"], default="z",       help="Vertical axis of the scan (default z)")
    ap.add_argument("--max_planes",  type=int,   default=15,                help="Maximum planes to extract (default 15)")
    ap.add_argument("--min_points",  type=int,   default=150,               help="Minimum downsampled points per element (default 150)")
    ap.add_argument("--dist_thresh", type=float, default=0.04,              help="Max point-to-plane distance in metres (default 0.04)")
    ap.add_argument("--seed",        type=int,   default=42,                help="Random seed (default 42)")
    args = ap.parse_args()

    try:
        result = detect_elements(
            path=args.scan,
            voxel=args.voxel,
            up_axis=args.up_axis,
            max_planes=args.max_planes,
            min_points=args.min_points,
            dist_thresh=args.dist_thresh,
            seed=args.seed,
        )
        # allow_nan=False: NaN is not valid JSON and would crash JSON.parse in Node.
        print(json.dumps(result, allow_nan=False), flush=True)
        return 0

    except Exception as exc:
        log.exception("Element detection failed: %s", exc)
        print(json.dumps({"error": str(exc)}), flush=True)
        return 2


def _hard_exit(code: int) -> None:
    """
    Flush stdout, then terminate via os._exit() so slow Open3D / OpenMP teardown
    cannot delay the 'exit' event Node is waiting for (see change_detector.py).
    """
    try:
        sys.stdout.flush()
    except Exception:
        pass
    os._exit(code)


if __name__ == "__main__":
    _hard_exit(main())
