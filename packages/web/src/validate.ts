import { RESERVED_EVENTS as sharedEvents, dropReserved } from '../../internal/validate';

export { validateEvent } from '../../internal/validate';

export const RESERVED_EVENTS = [...sharedEvents, '$frustration'];

export function callerProps(props: Record<string, unknown>) {
  const result = dropReserved(props);
  if (result.dropped) console.warn('duckpanel: reserved properties ignored');
  return result.props;
}
