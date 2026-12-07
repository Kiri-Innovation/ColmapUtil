import { useEffect, useLayoutEffect, useRef } from 'react';

const PAN_THRESHOLD = 4; // CSS pixels

// Both renderers use HoloEngine's column-major world-to-view matrix.
// Camera +X points right, +Y points down, and +Z points forward.
export function panViewerCamera(camera, targetRef, view, projection, canvas, dx, dy, depth) {
  const focalX = Math.abs(projection?.[0]) * canvas.clientWidth / 2;
  const focalY = Math.abs(projection?.[5]) * canvas.clientHeight / 2;
  if (!camera || !view || !(focalX > 0 && focalY > 0 && depth > 0)) return false;

  const right = -dx * depth / focalX;
  const down = -dy * depth / focalY;
  const delta = [0, 4, 8].map(i => right * view[i] + down * view[i + 1]);
  camera.position = camera.position.map((value, i) => value + delta[i]);
  if (targetRef?.current) {
    targetRef.current = targetRef.current.map((value, i) => value + delta[i]);
  }
  return true;
}

export function useViewerRightDrag(canvasRef, { pan, openMenu, navigation, enabled = true }) {
  const callbacks = useRef({ pan, openMenu });
  useLayoutEffect(() => {
    callbacks.current = { pan, openMenu };
  }, [pan, openMenu]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !enabled) return;
    let gesture = null;

    const clear = () => {
      const pointerId = gesture?.pointerId;
      gesture = null;
      navigation.setRightDown(false);
      if (pointerId != null && canvas.hasPointerCapture(pointerId)) {
        canvas.releasePointerCapture(pointerId);
      }
    };

    const down = event => {
      if (event.button !== 2 || event.pointerType !== 'mouse') return;
      clear();
      // Suppress compatibility mousedown, which the legacy camera controls
      // would otherwise interpret as a rotation.
      event.preventDefault();
      canvas.focus({ preventScroll: true });
      navigation.setRightDown(true);
      gesture = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        forced: navigation.isMenuModifier(event),
        panned: false,
      };
      canvas.setPointerCapture(event.pointerId);
    };

    const applyMotion = event => {
      if (!gesture.panned && (navigation.hasRightMenuModifier() || navigation.isMenuModifier(event))) {
        gesture.forced = true;
      }
      if (gesture.forced) return;
      const dx = event.clientX - gesture.x;
      const dy = event.clientY - gesture.y;
      if ((!dx && !dy) || (!gesture.panned && Math.hypot(dx, dy) < PAN_THRESHOLD)) return;
      if (callbacks.current.pan(dx, dy, canvas)) {
        gesture.panned = true;
        gesture.x = event.clientX;
        gesture.y = event.clientY;
      }
    };

    const move = event => {
      if (event.pointerId !== gesture?.pointerId) return;
      if (!(event.buttons & 2)) clear();
      else applyMotion(event);
    };

    const up = event => {
      if (event.pointerId !== gesture?.pointerId || event.button !== 2) return;
      applyMotion(event);
      const showMenu = !gesture.panned;
      clear();
      if (showMenu) callbacks.current.openMenu(event);
    };

    const cancel = event => {
      if (event.pointerId === gesture?.pointerId) clear();
    };

    const contextMenu = event => {
      event.preventDefault();
      // Chromium can dispatch contextmenu at press or release. Physical
      // right clicks belong to the pointer gesture in either ordering.
      if (event.button !== 2) callbacks.current.openMenu(event);
    };

    const listeners = {
      pointerdown: down,
      pointermove: move,
      pointerup: up,
      pointercancel: cancel,
      lostpointercapture: cancel,
      contextmenu: contextMenu,
    };
    for (const [type, listener] of Object.entries(listeners)) canvas.addEventListener(type, listener);
    window.addEventListener('blur', clear);
    return () => {
      clear();
      for (const [type, listener] of Object.entries(listeners)) canvas.removeEventListener(type, listener);
      window.removeEventListener('blur', clear);
    };
  }, [canvasRef, enabled, navigation]);
}
