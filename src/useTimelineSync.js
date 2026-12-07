import { useEffect, useRef } from 'react';
import { connectTimeline } from './timelineSync.js';

export function useTimelineSync(enabled, seek) {
  const bridge = useRef(null);
  const apply = useRef(seek);
  apply.current = seek;
  useEffect(() => {
    if (!enabled) return;
    const timeline = connectTimeline(progress => apply.current(progress));
    bridge.current = timeline;
    return () => {
      timeline.disconnect();
      bridge.current = null;
    };
  }, [enabled]);
  return (event, progress) => bridge.current?.scrub(event, progress);
}
