import { defineConfig } from 'tsup'

export default defineConfig({
  entry: { index: 'src/index.ts', cli: 'src/cli.ts' },
  format: ['esm'],
  dts: true,
  clean: true,
  target: 'node20',
  platform: 'node',
  // tsup cannot scope a banner to one entry; a shebang on index.js is harmless, and cli.js needs it.
  banner: { js: '#!/usr/bin/env node' },
})
