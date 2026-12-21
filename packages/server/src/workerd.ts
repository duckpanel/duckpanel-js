import { ServerClient as Core } from './index';
export * from './index';

export class ServerClient extends Core {
  protected override get runtime() {
    return { name: 'workerd' as const };
  }
}
