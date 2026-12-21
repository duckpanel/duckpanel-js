import Module from 'node:module';

/**
 * Metro's module registry, as far as these tests are concerned. The SDK looks its optional
 * modules up through `require` — a literal id at each call, which is what Metro records — and
 * under Vitest that `require` is Node's own, resolved from the file that calls it, so a module
 * is "installed" by answering `require` for that one id. `restoreModules` puts Node back.
 */
type Load = (request: string, parent: unknown, isMain: boolean) => unknown;

const node = Module as unknown as { _load: Load };
const realLoad = node._load;

export function installModules(modules: Record<string, unknown>): void {
  node._load = (request, parent, isMain) =>
    request in modules ? modules[request] : realLoad(request, parent, isMain);
}

export function restoreModules(): void {
  node._load = realLoad;
}
