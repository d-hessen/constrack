import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useAppData } from "../../app/data/useAppData";
import { ElementLegend } from "../../features/viewer3d/components/ElementLegend";
import { ElementPanel } from "../../features/viewer3d/components/ElementPanel";
import type { ElementFilters } from "../../features/viewer3d/elementInfo";
import { useElementOverlay, type LoadedModel } from "../../features/viewer3d/hooks/useElementOverlay";
import { VIEW_DIRECTION, viewDistance } from "../../features/viewer3d/viewDistance";
import { useElements } from "../../features/viewer3d/hooks/useElements";
import * as THREE from "three";
// @ts-ignore
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls';

const API_BASE = import.meta.env.VITE_API_BASE || '';

export function ModelPage() {
  const { data } = useAppData();
  const [searchParams] = useSearchParams();
  const containerRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scanId = searchParams.get("scanId") ?? data.selectedT2;
  const selectedScan = data.scans.find(s => s.id === scanId);
  // Depend on the id, not the object: scan objects are recreated on every data refresh,
  // which would otherwise tear down and rebuild the whole WebGL scene each time.
  const selectedScanId = selectedScan?.id;

  // Structural elements: the overlay attaches itself to `model` once the points are loaded.
  const [model, setModel] = useState<LoadedModel | null>(null);
  const [selectedElementId, setSelectedElementId] = useState<string | null>(null);
  // Ceilings start hidden: the default view is from above, where they cover the whole room.
  const [filters, setFilters] = useState<ElementFilters>({
    wall: true, floor: true, ceiling: false, unknown: true, declined: false,
  });
  const elementsApi = useElements(selectedScanId);
  useElementOverlay(model, elementsApi.elements, {
    selectedId: selectedElementId,
    filters,
    onSelect: setSelectedElementId,
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !selectedScanId) return;

    let cancelled = false;
    const abortController = new AbortController();

    // --- 1. SETUP SCENE ---
    // The renderer creates its own canvas so each mount gets a fresh WebGL context
    // that can be released explicitly on cleanup.
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
    } catch (err) {
      // three.js logs the browser's reason ("THREE.WebGLRenderer: A WebGL context could not be created. Reason: ...")
      console.error(err);
      setError(
        "Your browser refused to create a WebGL context, so the 3D viewer can't start. " +
        "Fully close and reopen the browser, and make sure hardware acceleration is enabled in its settings."
      );
      return;
    }
    renderer.domElement.style.display = "block";
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x111111);
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(75, 1, 0.01, 2000); // aspect is set by fitToContainer
    camera.position.set(10, 10, 10);
    cameraRef.current = camera;

    // Grid (Visual reference)
    const gridHelper = new THREE.GridHelper(30, 30, 0x444444, 0x111111);
    gridHelper.position.y = -0.01;
    scene.add(gridHelper);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.1;
    controlsRef.current = controls;

    // Keep canvas size and camera aspect in step with the container (window resize, side panel).
    const fitToContainer = () => {
      const { clientWidth: width, clientHeight: height } = container;
      if (!width || !height) return;
      renderer.setSize(width, height);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.render(scene, camera); // resizing clears the canvas; redraw now to avoid a flicker
    };
    fitToContainer();
    const resizeObserver = new ResizeObserver(fitToContainer);
    resizeObserver.observe(container);

    // --- 2. LOADING LOGIC ---
    async function loadPointCloud(scanId: string) {
      setLoading(true);
      setError(null);

      try {
        const token = localStorage.getItem("constrack_token");
        const headers: Record<string, string> = {
          'ngrok-skip-browser-warning': 'true'
        };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        // Request binary format for faster transfer
        const response = await fetch(`${API_BASE}/api/scans/${scanId}/points?format=binary`, {
          headers,
          signal: abortController.signal,
        });

        if (!response.ok) {
          // Try to parse error from JSON response
          try {
            const errorData = await response.json();
            throw new Error(errorData.error || `Failed: ${response.statusText}`);
          } catch {
            throw new Error(`Failed: ${response.statusText}`);
          }
        }

        // Parse binary response
        const buffer = await response.arrayBuffer();
        if (cancelled) return;
        const dataView = new DataView(buffer);

        // Read header
        const numPoints = dataView.getUint32(0, true); // little-endian
        const hasColors = dataView.getUint8(4) === 1;

        if (numPoints === 0) throw new Error("No points in file");

        // Read positions
        let offset = 5;
        const points: number[][] = [];
        for (let i = 0; i < numPoints; i++) {
          const x = dataView.getFloat32(offset, true); offset += 4;
          const y = dataView.getFloat32(offset, true); offset += 4;
          const z = dataView.getFloat32(offset, true); offset += 4;
          points.push([x, y, z]);
        }

        // Read colors if present
        let colors: number[][] | undefined;
        if (hasColors) {
          colors = [];
          for (let i = 0; i < numPoints; i++) {
            const r = dataView.getFloat32(offset, true); offset += 4;
            const g = dataView.getFloat32(offset, true); offset += 4;
            const b = dataView.getFloat32(offset, true); offset += 4;
            colors.push([r, g, b]);
          }
        }

        if (!points || points.length === 0) throw new Error("No points in file");

        // --- PREPARE GEOMETRY ---
        // 1. Center the raw data mathematically
        // We do NOT delete any points. We just shift them so the center is at (0,0,0)
        const geometry = new THREE.BufferGeometry();
        const positions = new Float32Array(points.length * 3);
        const colorArray = colors ? new Float32Array(points.length * 3) : null;

        // Calculate average center (Centroid) to normalize positions
        let sumX = 0, sumY = 0, sumZ = 0;
        for (let i = 0; i < points.length; i++) {
          sumX += points[i][0];
          sumY += points[i][1];
          sumZ += points[i][2];
        }
        const centerX = sumX / points.length;
        const centerY = sumY / points.length;
        const centerZ = sumZ / points.length;

        // Fill arrays (Shifting all points by the center)
        for (let i = 0; i < points.length; i++) {
          positions[i * 3] = points[i][0] - centerX;
          positions[i * 3 + 1] = points[i][1] - centerY;
          positions[i * 3 + 2] = points[i][2] - centerZ;

          if (colorArray && colors && colors[i]) {
            colorArray[i * 3] = colors[i][0];
            colorArray[i * 3 + 1] = colors[i][1];
            colorArray[i * 3 + 2] = colors[i][2];
          }
        }

        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        if (colorArray) {
          geometry.setAttribute('color', new THREE.BufferAttribute(colorArray, 3));
        }

        // 2. Scale it to fit the screen
        // We scale the whole "Floor" to be roughly 10 units wide
        geometry.computeBoundingBox();
        const box = geometry.boundingBox!;
        const maxDim = Math.max(
          box.max.x - box.min.x,
          box.max.y - box.min.y,
          box.max.z - box.min.z
        );
        const scaleFactor = 10 / maxDim;
        geometry.scale(scaleFactor, scaleFactor, scaleFactor);

        // --- MATERIAL (Dense points for realistic surface with 200k points) ---
        const material = new THREE.PointsMaterial({
          color: colorArray ? undefined : 0x00ffff,
          vertexColors: !!colorArray,
          size: 0.10,            // Point size for visualization
          sizeAttenuation: true
        });

        const pointCloud = new THREE.Points(geometry, material);
        pointCloud.name = "targetModel";

        // --- ORIENTATION FIX (The "Lifted" Fix) ---
        // Rotate -90 degrees on X. This lays a vertical "Z-up" scan flat on the floor.
        pointCloud.rotation.x = -Math.PI / 2;

        // Lift it up so it sits on the grid
        const rotatedBox = new THREE.Box3().setFromObject(pointCloud);
        const bottomY = rotatedBox.min.y;
        pointCloud.position.y = -bottomY;

        scene.add(pointCloud);
        setModel({
          points: pointCloud,
          center: new THREE.Vector3(centerX, centerY, centerZ),
          scale: scaleFactor,
          camera,
          canvas: renderer.domElement,
        });

        // --- VIEW RESET ---
        // Calculate the NEW box after rotation and positioning
        // This ensures we see the whole floor, not just the center
        setTimeout(handleResetView, 100);

      } catch (err) {
        if (cancelled) return;
        console.error(err);
        const msg = err instanceof Error ? err.message : "Error loading";
        setError(msg);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    renderer.setAnimationLoop(() => {
      controls.update();
      renderer.render(scene, camera);
    });

    loadPointCloud(selectedScanId);

    return () => {
      cancelled = true;
      abortController.abort();

      // Stop rendering and free GPU resources; otherwise each scan switch leaks a
      // WebGL context until the browser refuses to create new ones.
      renderer.setAnimationLoop(null);
      resizeObserver.disconnect();
      setModel(null);
      controls.dispose();
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        mesh.geometry?.dispose();
        const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(material)) material.forEach(m => m.dispose());
        else material?.dispose();
      });
      scene.clear();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();

      sceneRef.current = null;
      rendererRef.current = null;
      controlsRef.current = null;
      cameraRef.current = null;
    };
  }, [selectedScanId]);

  const handleResetView = () => {
    if (!sceneRef.current || !cameraRef.current || !controlsRef.current) return;

    const model = sceneRef.current.getObjectByName("targetModel");
    if (!model) return;

    // Get the World Bounding Box (Handles the rotation correctly)
    const box = new THREE.Box3().setFromObject(model);
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());

    // Position camera looking down at an angle, just far enough to see the whole model
    const distance = viewDistance(size, cameraRef.current);
    cameraRef.current.position.copy(center).addScaledVector(VIEW_DIRECTION, distance);
    cameraRef.current.lookAt(center);

    // Set orbit pivot to the center of the floor
    controlsRef.current.target.copy(center);
    controlsRef.current.update();
  };

  const handleRotate = (axis: 'x' | 'y' | 'z') => {
    if (sceneRef.current) {
      const model = sceneRef.current.getObjectByName("targetModel");
      if (model) {
        // Rotate the model in place
        model.rotation[axis] += Math.PI / 4;
      }
    }
  };

  if (!selectedScan) return <div>Select a scan</div>;

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center flex-wrap gap-4">
        <div>
          <div className="text-2xl font-semibold">3D Model</div>
          <div className="text-sm muted">Viewing: {selectedScan.name}</div>
        </div>

        <div className="flex gap-2">
          <button
            onClick={handleResetView}
            className="px-3 py-1.5 bg-green-600 text-white rounded hover:bg-green-700 text-sm font-medium"
          >
            Reset View
          </button>
          <button onClick={() => handleRotate('x')} className="px-3 py-1.5 bg-gray-700 text-white rounded hover:bg-gray-600 text-sm">
            Rot X
          </button>
          <button onClick={() => handleRotate('y')} className="px-3 py-1.5 bg-blue-600 text-white rounded hover:bg-blue-700 text-sm">
            Rot Y
          </button>
          <button onClick={() => handleRotate('z')} className="px-3 py-1.5 bg-gray-700 text-white rounded hover:bg-gray-600 text-sm">
            Rot Z
          </button>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="border border-app rounded-lg overflow-hidden bg-gray-900 relative">
          <div ref={containerRef} className="w-full h-125 lg:h-[max(31.25rem,calc(100vh-14rem))]" />
          <div className="absolute left-3 top-3">
            <ElementLegend elements={elementsApi.elements} filters={filters} onChange={setFilters} />
          </div>
          {loading && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/50 text-white">
              Loading...
            </div>
          )}
          {error && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/80 text-red-400 p-4 text-center">
              {error}
            </div>
          )}
        </div>

        <ElementPanel
          api={elementsApi}
          selectedId={selectedElementId}
          onSelect={setSelectedElementId}
          className="lg:h-[max(31.25rem,calc(100vh-14rem))] lg:overflow-y-auto"
        />
      </div>

      <div className="text-xs muted flex justify-between px-1">
        <span>Click: Select element | Left Drag: Rotate | Right Drag: Pan | Scroll: Zoom</span>
      </div>
    </div>
  );
}