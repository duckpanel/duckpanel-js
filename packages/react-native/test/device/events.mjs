/**
 * The events a scenario's checks may count: those received since its launch (`from`, an index into
 * the runner's arrival-ordered list) from the process it launched, named by the `$session_id` of
 * that process's `device scenario` track, plus summaries (`$frame_stats`, `$network_stats`), which
 * carry no session id. A previous process's late batch never counts.
 */
export function launchedEvents(events, from, name) {
  const since = events.slice(from);
  const sid = since.find(e => e.event === 'device scenario' && e.props?.scenario === name)?.props?.$session_id;
  return since.filter(e => e.props?.$session_id === undefined
    ? e.event === '$frame_stats' || e.event === '$network_stats'
    : e.props.$session_id === sid);
}
