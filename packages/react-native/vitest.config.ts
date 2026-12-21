/**
 * Every Expo and React Native module is mocked: the tests run in Node, without a phone.
 * The `paths` in `tsconfig.json` point the same ids at the same files for `tsc`.
 */
import { defineConfig } from 'vitest/config';

const mock = (file: string): string => new URL(`./test/mocks/${file}`, import.meta.url).pathname;

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
  resolve: {
    alias: [
      { find: /^@expo\/config-plugins$/, replacement: mock('expo-config-plugins.ts') },
      { find: /^expo-sqlite\/kv-store$/, replacement: mock('expo-sqlite-kv-store.ts') },
      { find: /^expo-application$/, replacement: mock('expo-application.ts') },
      { find: /^expo-constants$/, replacement: mock('expo-constants.ts') },
      { find: /^expo-device$/, replacement: mock('expo-device.ts') },
      { find: /^react-native$/, replacement: mock('react-native.ts') },
      { find: /^react$/, replacement: mock('react.ts') },
    ],
  },
});
