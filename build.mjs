import * as esbuild from 'esbuild';
import { cpSync, watch as fsWatch } from 'node:fs';

const watch = process.argv.includes('--watch');

const copyPublicDir = () => cpSync('public', 'dist', { recursive: true });

const copyPublic = {
  name: 'copy-public',
  setup(build) {
    build.onEnd(copyPublicDir);
  },
};

const options = {
  entryPoints: ['src/background.ts', 'src/sidepanel.ts'],
  bundle: true,
  format: 'esm',
  target: 'chrome121',
  outdir: 'dist',
  sourcemap: false,
  plugins: [copyPublic],
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  fsWatch('public', { recursive: true }, copyPublicDir);
  console.log('watching…');
} else {
  await esbuild.build(options);
  console.log('built → dist/');
}
