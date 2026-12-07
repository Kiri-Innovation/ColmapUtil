// v2 snapshots with a frame restore the exact navigation axes, including
// their pitch branch across a pole. Older snapshots used Y-based heading
// angles and an optional screen-only roll.
export function restoreViewerOrientation(camera, view, heading, yaw, pitch) {
  if (camera.setNavigationFrame(view.cameraFrame)) return;
  const legacyUp = [0, 1, 0];
  camera.setNavigationFrame({ up: legacyUp, heading, yaw, pitch });
  const up = view.up;
  if (Array.isArray(up) && up.length === 3 && up.every(Number.isFinite) &&
      Math.hypot(...up) > 1e-6 && up.some((value, i) => value !== legacyUp[i])) {
    camera.aimNavigation(camera.rotation.map(row => row[2]), up);
  }
  if (Number.isFinite(view.roll) && view.roll) camera.rollNavigation(view.roll);
}
