import { connectViewerBus } from './viewerBus.js';
import { TIMELINE_TOPIC, validProgress } from './viewerBusProtocol.js';

/** Optional HoloLab iframe protocol. Its only output is a trusted modified mouse scrub or timeline wheel. */
export function connectTimeline(seek) {
  const bus = connectViewerBus();
  bus.subscribe(TIMELINE_TOPIC, progress => { if (validProgress(progress)) seek(progress); });
  let session;
  const send = (type, progress) => parent.postMessage({ type, version: 1, session, progress }, location.origin);
  function receive(event) {
    const data = event.data;
    if (bus.connected || event.source !== parent || event.origin !== location.origin || data?.version !== 1) return;
    if (data.type === 'hololab-timeline-init' && typeof data.session === 'string') {
      session = data.session;
      send('hololab-timeline-ready');
    }
    const { progress } = data;
    if (data.type === 'hololab-timeline-seek' && session && data.session === session &&
        Number.isFinite(progress) && progress >= 0 && progress <= 1) seek(progress);
  }
  if (window.parent !== window) {
    window.addEventListener('message', receive);
    send('hololab-timeline-probe');
  }
  return {
    scrub(event, progress) {
      if (!event.isTrusted || !event.metaKey || !validProgress(progress)) return;
      if (event.type === 'wheel' ? event.ctrlKey : event.pointerType !== 'mouse') return;
      if (bus.connected) bus.publish(TIMELINE_TOPIC, progress);
      else if (session) send('hololab-timeline-scrub', progress);
    },
    disconnect() {
      bus.disconnect();
      if (session) send('hololab-timeline-unready');
      session = undefined;
      window.removeEventListener('message', receive);
    },
  };
}

/** Observe a native range without changing its focus, mouse capture or keyboard behavior. */
export function bindTimelineRange(input, seek) {
  let pointer;
  let keyboardInput = false;
  let moved = false;
  const bridge = connectTimeline(progress => {
    if (!pointer && !input.disabled) seek(progress);
  });
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  input.addEventListener('pointerdown', event => {
    if (event.isTrusted && event.pointerType === 'mouse' && event.button === 0) {
      pointer = event;
      moved = false;
      keyboardInput = false;
    }
  }, options);
  window.addEventListener('pointermove', event => {
    if (pointer?.pointerId === event.pointerId) {
      moved ||= event.clientX !== pointer.clientX;
      pointer = event.buttons & 1 ? event : undefined;
      keyboardInput = false;
    }
  }, { ...options, capture: true });
  const end = event => {
    if (pointer?.pointerId === event.pointerId) pointer = undefined;
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    window.addEventListener(type, end, { ...options, capture: true });
  }
  window.addEventListener('blur', () => { pointer = undefined; }, options);
  input.addEventListener('keydown', () => { keyboardInput = true; }, options);
  input.addEventListener('input', event => {
    const span = Number(input.max) - Number(input.min);
    if (pointer && moved && !keyboardInput && event.isTrusted && span > 0) bridge.scrub(pointer, (input.valueAsNumber - Number(input.min)) / span);
  }, options);
  return () => {
    listeners.abort();
    bridge.disconnect();
  };
}
