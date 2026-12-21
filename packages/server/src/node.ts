import { ProcessClient as Core } from './process';
export * from './index';

export class ServerClient extends Core {
  protected override get runtime() {
    return { name: 'node' as const, version: process.versions.node };
  }
}
