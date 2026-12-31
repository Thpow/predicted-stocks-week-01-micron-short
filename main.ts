// Sandbox entrypoint for predicted-stocks-week-01 (program/v1, Node 22, standard library only).
// Copies PREDICTED.json from the repository root to /output/PREDICTED.json.

import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

function inputDir() {
  return process.env.MAKEFUN_BOT_DIR?.trim() || process.env.MAKEFUN_INPUT_DIR?.trim() || HERE;
}

function outputDir() {
  return process.env.MAKEFUN_OUTPUT_DIR?.trim() || '/output';
}

const botDir = inputDir();
const outDir = outputDir();

mkdirSync(outDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${botDir}: ${err.message}`);
  process.exit(1);
}
console.log(`copied PREDICTED.json to ${join(outDir, 'PREDICTED.json')}`);
