import {useEffect, useLayoutEffect, useState} from 'react';
import {progressLifetimeMs} from '../../../../sdk/src/progress';
import type {DevState, WorkspaceState} from '@/data/contract';

export type Activity = {
  label: 'Working' | 'Updating' | 'Updated' | 'Ready';
  detail: string;
};

// The workspace clock is local. Stop claiming activity even if polling stops.
// Compare take numbers, not generation or revision (those include knob edits).
export function useSongActivity(source: DevState, progress: WorkspaceState['progress'], playable: boolean): Activity | null {
  // A knob edit can make the latest revision temporarily unplayable.
  // Remember readiness for the take without changing transport state.
  const [last, setLast] = useState({take:source.take, playable:false});
  const [updated, setUpdated] = useState(false);
  const [expired, setExpired] = useState<number>();
  const expiresAt = progress?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(() => setExpired(expiresAt), Math.min(progressLifetimeMs, Math.max(0, expiresAt - Date.now())));
    return () => clearTimeout(timer);
  }, [expiresAt]);
  // A take can arrive over the event stream before the next workspace poll
  // clears its Working message. Don't briefly replay that message on adoption.
  const [building, setBuilding] = useState<{take?: number; expiresAt?: number}>();
  useLayoutEffect(() => {
    if (source.buildStatus === 'building') setBuilding({take:source.take, expiresAt});
  }, [source.buildStatus, source.generation]);
  const stale = building && building.take !== source.take && building.expiresAt === expiresAt;
  const newTake = last.take !== source.take;
  const takeReady = playable || (!newTake && last.playable);
  const adopted = playable && !source.comparing && source.incoming === undefined && source.buildStatus === 'ready';
  useLayoutEffect(() => {
    if (!adopted || (!newTake && last.playable)) return;
    setLast({take:source.take, playable:true});
    if (newTake) setUpdated(true);
  }, [adopted, source.take, newTake, last.playable]);
  useEffect(() => {
    if (!updated) return;
    const timer = setTimeout(() => setUpdated(false), 10_000);
    return () => clearTimeout(timer);
  }, [updated, last.take]);

  if (source.comparing || source.incoming !== undefined || source.buildStatus === 'error') return null;
  if (source.buildStatus === 'building' || (!playable && newTake)) {
    return {label:'Updating', detail:'Preparing the next take'};
  }
  if (progress && !stale && progress.expiresAt !== expired && progress.expiresAt > Date.now()) {
    if (progress.phase === 'working') {
      // The animated dots already provide the trailing ellipsis.
      const message = progress.message?.replace(/(?:…|\.{3})\s*$/, '');
      return {label:'Working', detail:message || 'Working on the next take'};
    }
    if (takeReady) return {label:'Ready', detail:'Ready for feedback.' + (source.takeNote ? ' ' + source.takeNote : '')};
  }
  // Keep the disclosure mounted on the first playable frame, before the
  // effect starts the ten-second notice. This also preserves keyboard focus.
  if ((newTake || updated) && takeReady) return {label:'Updated', detail:source.takeNote || 'The new take is ready to hear.'};
  return null;
}
