import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../rpa/node_modules/playwright/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const svg = await fs.readFile(path.join(here, 'lison-icon.svg'), 'utf8');
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 256, height: 256 } });
  await page.setContent(`<style>html,body{margin:0;width:256px;height:256px;background:transparent}svg{display:block;width:256px;height:256px}</style>${svg}`);
  const pngPath = path.join(here, 'lison-icon.png');
  await page.locator('svg').screenshot({ path: pngPath, omitBackground: true });
  const png = await fs.readFile(pngPath);
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header.writeUInt8(0, 6);
  header.writeUInt8(0, 7);
  header.writeUInt8(0, 8);
  header.writeUInt8(0, 9);
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(22, 18);
  await fs.writeFile(path.join(here, 'lison-icon.ico'), Buffer.concat([header, png]));
} finally {
  await browser.close();
}
