import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';

const version = process.env.VERSION === 'first' ? 'first' : 'second';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));

export default {
  root: here('.'),
  plugins: [react()],
  resolve: { alias: { '@payments': here(`../${version}/payments.js`), '@session': here(`../${version}/session.js`) } },
  build: { outDir: here(`../dist/${version}`), emptyOutDir: true },
};
