import { defineConfig } from 'vitest/config';

// The specs open the ROOT files in test-data/ from disk.
export default defineConfig({
  test: { environment: 'node', testTimeout: 60_000 },
});
