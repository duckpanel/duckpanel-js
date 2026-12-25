import { expect, it } from 'vitest';
import { launchedEvents } from './device/events.mjs';

const track = (event: string, sid: string, props: Record<string, unknown> = {}) =>
  ({ event, props: { $session_id: sid, ...props } });

it('keeps only the launched process and session-less summaries received after the launch', () => {
  const stale = track('$app_start', 'old', { $start_kind: 'warm' });
  const events = [
    track('device scenario', 'older', { scenario: 'appstart' }),
    // Received after the launch, from the previous process.
    stale,
    track('$app_start', 'new', { $start_kind: 'cold' }),
    { event: '$frame_stats', props: { $scene: 'Frame test' } },
    track('device scenario', 'new', { scenario: 'appstart' }),
    track('$app_start', 'new', { $start_kind: 'warm' }),
  ];
  expect(launchedEvents(events, 1, 'appstart')).toStrictEqual([events[2], events[3], events[4], events[5]]);
});

it('keeps nothing but summaries until the launched process names its scenario', () => {
  const events = [track('$app_start', 'old'), { event: '$network_stats', props: {} }];
  expect(launchedEvents(events, 0, 'appstart')).toStrictEqual([events[1]]);
});
