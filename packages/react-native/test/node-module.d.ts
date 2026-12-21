/**
 * `@types/node` is not a dependency of this package, so the one member the tests hook —
 * Node's module loader, which is what a `require` in these sources ends up calling — is
 * declared here and nowhere else.
 */
declare module 'node:module' {
  const Module: {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  export default Module;
}
