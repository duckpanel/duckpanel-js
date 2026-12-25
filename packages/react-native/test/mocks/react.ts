/**
 * The stand-in for `react`: `useEffect` remembers its callback, so a test can run it the way
 * React does after a render.
 */
let effect: (() => void) | undefined;

export const useEffect = (run: () => void): void => {
  effect = run;
};

/** Runs the effect the last hook call registered: the render a test never does. */
export function runEffect(): void {
  const run = effect;
  effect = undefined;
  run?.();
}

export const forwardRef = (render: unknown) => ({ render });
export const createElement = (type: unknown, props: unknown) => ({ type, props });
