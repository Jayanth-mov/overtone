/**
 * Page-style playhead following, driven by the shared animation frame loop.
 * When "Follow Playhead" is on and the playhead runs off the right edge (or
 * jumps somewhere off screen: a seek from another panel, a loop wrap, or
 * playback starts while it is off screen), the view turns a page so the
 * playhead sits near the left edge. A playhead the user scrolled or zoomed away
 * from is left alone. See coords.FollowTracker / followView.
 */
import { useEffect } from 'react';
import { engine } from '../audio/engine';
import { subscribeFrame } from '../audio/hooks';
import { selectVisibleRange, useView } from '../state/view';
import { FollowTracker } from './coords';

/** True while a pointer drag is in progress in the editor (following pauses). */
export const dragState = { active: false };

export function useFollowPlayhead(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const tracker = new FollowTracker(engine.getTime(), selectVisibleRange(useView.getState()), engine.isPlaying());
    return subscribeFrame((t) => {
      const s = useView.getState();
      const next = tracker.step(t, selectVisibleRange(s), {
        enabled: s.followPlayhead && !dragState.active,
        playing: engine.isPlaying(),
        duration: s.duration,
      });
      if (next) {
        s.setView(next.start, next.end);
        tracker.applied(selectVisibleRange(useView.getState()));
      }
    });
  }, [enabled]);
}
