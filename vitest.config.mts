import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/use-server-time/**/*.test.ts', 'tests/use-server-time/**/*.test.tsx'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'tests/use-server-time/browser/**/*.spec.ts',
      'tests/use-server-time/consumers/**',
    ],
    passWithNoTests: false,
  },
});
