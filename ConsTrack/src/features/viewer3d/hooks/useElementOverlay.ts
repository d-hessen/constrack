// Draws one translucent, clickable box per structural element on top of the point cloud.
import { useEffect, useRef } from "react";
import * as THREE from "three";
import type { StructuralElement } from "../../../app/data/types";
import { DECLINED_COLOR, LABEL_COLORS, REVIEW_COLOR, isFlagged, type ElementFilters } from "../elementInfo";

/** What the viewer hands over once a point cloud is on screen. */
export type LoadedModel = {
  points: THREE.Points;
  /** The viewer draws each scan point p at (p - center) * scale. */
  center: THREE.Vector3;
  scale: number;
  camera: THREE.Camera;
  canvas: HTMLCanvasElement;
};

type ElementMesh = THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial>;
type Outline = THREE.LineSegments<THREE.EdgesGeometry, THREE.LineBasicMaterial>;

type Overlay = {
  group: THREE.Group;
  box: THREE.BoxGeometry;
  edges: THREE.EdgesGeometry;
  items: Map<string, { mesh: ElementMesh; outline: Outline }>;
};

/** A press that moves further than this is an orbit or pan, not a click. */
const CLICK_TOLERANCE_PX = 5;
/** Added around each box (metres) so it encloses the surface instead of cutting through its points. */
const PADDING_M = 0.04;
/** Points this close (metres) to a hidden element disappear with it. */
const HIDE_MARGIN_M = 0.12;

/**
 * The scene itself is never rebuilt here: selecting, reviewing and filtering only
 * change the materials and visibility of existing meshes.
 */
export function useElementOverlay(
  model: LoadedModel | null,
  elements: StructuralElement[],
  options: { selectedId: string | null; filters: ElementFilters; onSelect: (id: string | null) => void }
) {
  const { selectedId, filters, onSelect } = options;
  const overlayRef = useRef<Overlay | null>(null);
  const onSelectRef = useRef(onSelect);
  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  // One group per loaded scan, plus click handling.
  useEffect(() => {
    if (!model) return;
    const { points, center, scale, camera, canvas } = model;

    // As a child of the point cloud the group follows its rotation and position. Its own
    // scale and offset repeat what the viewer did to the points, so everything inside
    // can be placed directly in the scan's original coordinates.
    const group = new THREE.Group();
    group.scale.setScalar(scale);
    group.position.copy(center).multiplyScalar(-scale);
    points.add(group);

    const box = new THREE.BoxGeometry(1, 1, 1);
    const overlay: Overlay = { group, box, edges: new THREE.EdgesGeometry(box), items: new Map() };
    overlayRef.current = overlay;

    const raycaster = new THREE.Raycaster();
    const elementAt = (e: PointerEvent): string | null => {
      const rect = canvas.getBoundingClientRect();
      const pointer = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        1 - ((e.clientY - rect.top) / rect.height) * 2
      );
      raycaster.setFromCamera(pointer, camera);
      const visible = group.children.filter((child) => child.visible); // Raycaster ignores `visible`
      return raycaster.intersectObjects(visible, false)[0]?.object.name ?? null;
    };

    let press: { id: number; x: number; y: number } | null = null;
    const onDown = (e: PointerEvent) => {
      // A second finger means pinch or pan, so the whole gesture stops being a click.
      press = e.isPrimary && e.button === 0 ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
    };
    const onUp = (e: PointerEvent) => {
      const start = press;
      press = null;
      if (start?.id !== e.pointerId) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > CLICK_TOLERANCE_PX) return;
      onSelectRef.current(elementAt(e));
    };
    const onMove = (e: PointerEvent) => {
      if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > CLICK_TOLERANCE_PX) press = null;
      if (e.buttons === 0) canvas.style.cursor = elementAt(e) ? "pointer" : "";
    };
    const onCancel = () => {
      press = null;
    };
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointercancel", onCancel);

    return () => {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointercancel", onCancel);
      group.removeFromParent();
      for (const { mesh, outline } of overlay.items.values()) {
        mesh.material.dispose();
        outline.material.dispose();
      }
      box.dispose();
      overlay.edges.dispose();
      overlayRef.current = null;
    };
  }, [model]);

  // Add and remove boxes to match `elements`, and restyle the rest in place.
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!model || !overlay) return;
    const { group, items } = overlay;

    const ids = new Set(elements.map((el) => el.id));
    for (const [id, { mesh, outline }] of items) {
      if (ids.has(id)) continue;
      group.remove(mesh);
      mesh.material.dispose();
      outline.material.dispose();
      items.delete(id);
    }

    for (const el of elements) {
      let item = items.get(el.id);
      if (!item) {
        item = createItem(el, overlay);
        items.set(el.id, item);
        group.add(item.mesh);
      }
      applyStyle(item.mesh, item.outline, el, el.id === selectedId, filters);
    }
  }, [model, elements, selectedId, filters]);

  // Hiding a label also hides its scan points, otherwise a ceiling would still block
  // the view into the room. The key changes only when a different set must be hidden.
  const hidden = elements.filter((el) => el.status !== "declined" && !filters[el.label]);
  const hiddenKey = hidden.map((el) => el.id).join();
  const hiddenRef = useRef(hidden);
  useEffect(() => {
    hiddenRef.current = hidden;
  });
  useEffect(() => {
    if (model) hidePointsInside(model, hiddenRef.current);
  }, [model, hiddenKey]);
}

/** Rotation of an element's box. The detector stores it row by row; its columns are the axes. */
function boxAxes(el: StructuralElement): [THREE.Vector3, THREE.Vector3, THREE.Vector3] {
  const r = el.obb.rotation;
  const column = (i: number) => new THREE.Vector3(r[0][i], r[1][i], r[2][i]);
  return [column(0), column(1), column(2)];
}

function createItem(el: StructuralElement, overlay: Overlay): { mesh: ElementMesh; outline: Outline } {
  const mesh: ElementMesh = new THREE.Mesh(
    overlay.box,
    new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide })
  );
  const [x, y, z] = el.obb.extent;
  mesh.name = el.id;
  mesh.position.fromArray(el.obb.center);
  mesh.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(...boxAxes(el)));
  mesh.scale.set(x + PADDING_M, y + PADDING_M, z + PADDING_M);

  const outline: Outline = new THREE.LineSegments(
    overlay.edges,
    new THREE.LineBasicMaterial({ transparent: true, depthWrite: false })
  );
  mesh.add(outline);
  return { mesh, outline };
}

/** Colour = type of element. Strength = how much it needs the user's attention. */
function applyStyle(
  mesh: ElementMesh,
  outline: Outline,
  el: StructuralElement,
  selected: boolean,
  filters: ElementFilters
) {
  const declined = el.status === "declined";
  let color = declined ? DECLINED_COLOR : LABEL_COLORS[el.label];
  let line = color;
  let fillOpacity = 0.25;
  let lineOpacity = 0.8;

  if (declined) {
    fillOpacity = 0.1;
    lineOpacity = 0.4;
  } else if (el.status === "confirmed") {
    fillOpacity = 0.08;
    lineOpacity = 0.35;
  } else if (isFlagged(el)) {
    color = LABEL_COLORS[el.label];
    line = REVIEW_COLOR;
    fillOpacity = 0.5;
    lineOpacity = 1;
  }
  if (selected) {
    line = "#ffffff";
    fillOpacity = 0.6;
    lineOpacity = 1;
  }

  mesh.material.color.set(color);
  mesh.material.opacity = fillOpacity;
  outline.material.color.set(line);
  outline.material.opacity = lineOpacity;

  // The selected element shows through everything in front of it, so picking it from
  // the list always reveals where it is, even if its type is filtered out.
  mesh.visible = selected || (declined ? filters.declined : filters[el.label]);
  mesh.material.depthTest = outline.material.depthTest = !selected;
  mesh.renderOrder = outline.renderOrder = selected ? 2 : 1;
}

/**
 * Stop drawing the scan points that belong to `hidden`. Uses an index buffer, so the
 * point data itself is never touched and showing them again is instant.
 */
function hidePointsInside({ points, center, scale }: LoadedModel, hidden: StructuralElement[]) {
  const geometry = points.geometry;
  const position = geometry.getAttribute("position");
  if (!geometry.index) {
    if (!hidden.length) return;
    geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(position.count), 1));
  }

  const boxes = hidden.map((el) => ({
    center: new THREE.Vector3().fromArray(el.obb.center),
    axes: boxAxes(el),
    half: el.obb.extent.map((size) => size / 2 + HIDE_MARGIN_M),
  }));
  const p = new THREE.Vector3();
  const index = geometry.index!;
  let shown = 0;
  for (let i = 0; i < position.count; i++) {
    const isHidden = boxes.some((b) => {
      p.fromBufferAttribute(position, i).divideScalar(scale).add(center).sub(b.center);
      return b.axes.every((axis, k) => Math.abs(p.dot(axis)) <= b.half[k]);
    });
    if (!isHidden) index.setX(shown++, i);
  }
  index.needsUpdate = true;
  geometry.setDrawRange(0, shown);
}
