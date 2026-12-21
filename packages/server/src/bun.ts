import { ProcessClient as Core } from './process';
export * from './index';

export class ServerClient extends Core {
  protected override get runtime() {
    return { name: 'bun' as const, version: (globalThis as { Bun?: { version: string } }).Bun?.version };
  }
}
