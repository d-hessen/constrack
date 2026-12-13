import * as THREE from "three";

/** Looking down at an angle: as high above the model as in front of it. */
export const VIEW_DIRECTION = new THREE.Vector3(0, 1, 1).normalize();
const VIEW_UP = new THREE.Vector3(0, 1, -1).normalize();

/** How far from its centre a camera in VIEW_DIRECTION must be to see a whole box of this size. */
export function viewDistance(size: THREE.Vector3, camera: THREE.PerspectiveCamera): number {
  const tanVertical = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const tanHorizontal = tanVertical * camera.aspect;
  let distance = 0;
  for (const x of [-0.5, 0.5]) for (const y of [-0.5, 0.5]) for (const z of [-0.5, 0.5]) {
    const corner = new THREE.Vector3(x, y, z).multiply(size);
    // Corners nearer to the camera look bigger, so they need more distance.
    const nearer = corner.dot(VIEW_DIRECTION);
    distance = Math.max(
      distance,
      nearer + Math.abs(corner.x) / tanHorizontal,
      nearer + Math.abs(corner.dot(VIEW_UP)) / tanVertical
    );
  }
  return distance * 1.1; // a little space around it
}
