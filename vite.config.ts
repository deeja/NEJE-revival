import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Relative URLs, so the build works at a GitHub Pages project path or any
  // other directory without being rebuilt.
  base: './',
  test: { include: ['tests/**/*.test.ts'] },
});
