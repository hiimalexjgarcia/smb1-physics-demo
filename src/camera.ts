import { CAMERA_FOLLOW_X_FACTOR, CAMERA_LERP } from './config';

export interface CameraState {
  x: number;
}

export function createCamera(): CameraState {
  return { x: 0 };
}

export function resetCamera(camera: CameraState): void {
  camera.x = 0;
}

/** Smooth horizontal follow camera (demo-only; not SMB scroll rules). */
export function updateCamera(camera: CameraState, playerPx: number, canvasWidth: number): void {
  const targetCam = playerPx - canvasWidth * CAMERA_FOLLOW_X_FACTOR;
  const next = camera.x + (targetCam - camera.x) * CAMERA_LERP;
  camera.x = next < 0 ? 0 : next;
}
