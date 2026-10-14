import fs from 'node:fs';
import fsp from 'node:fs/promises';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const clean = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
const normalized = (value) => clean(value).toLocaleUpperCase('pt-BR')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '');

export async function locateSignatureAnchor(pdfBytes, label = 'TOSADORA') {
  const loadingTask = getDocument({ data: new Uint8Array(pdfBytes), disableWorker: true });
  try {
    const pdf = await loadingTask.promise;
    const expected = normalized(label);
    for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex++) {
      const page = await pdf.getPage(pageIndex + 1);
      const content = await page.getTextContent();
      const item = content.items.find((candidate) => normalized(candidate.str).includes(expected));
      if (!item || !Array.isArray(item.transform)) continue;
      return {
        pageIndex,
        centerX: Number(item.transform[4]) + (Number(item.width) / 2),
        baselineY: Number(item.transform[5]),
      };
    }
    return null;
  } finally {
    await loadingTask.destroy();
  }
}

export async function stampGroomingPdf({
  source,
  destination,
  professional,
  fontPath,
  fontSize = 20,
  maxWidth = 190,
  fallbackY = 326,
  offsetY = 12,
  label = 'TOSADORA',
}) {
  const pdfBytes = await fsp.readFile(source);
  const anchor = await locateSignatureAnchor(pdfBytes, label);
  const document = await PDFDocument.load(pdfBytes);
  document.registerFontkit(fontkit);
  const font = fontPath && fs.existsSync(fontPath)
    ? await document.embedFont(await fsp.readFile(fontPath))
    : await document.embedFont(StandardFonts.TimesRomanItalic);
  const pages = document.getPages();
  const page = pages[anchor?.pageIndex ?? 0];
  const rawFirstName = clean(professional).split(/\s+/)[0] || 'Tosadora';
  const signatureName = rawFirstName.charAt(0).toLocaleUpperCase('pt-BR')
    + rawFirstName.slice(1).toLocaleLowerCase('pt-BR');
  let size = Math.max(10, Number(fontSize) || 20);
  const allowedWidth = Math.max(100, Number(maxWidth) || 190);
  const naturalWidth = font.widthOfTextAtSize(signatureName, size);
  if (naturalWidth > allowedWidth) size = Math.max(10, size * (allowedWidth / naturalWidth));
  const textWidth = font.widthOfTextAtSize(signatureName, size);
  const targetCenterX = anchor?.centerX ?? (page.getWidth() / 2);
  const x = Math.max(10, Math.min(page.getWidth() - textWidth - 10, targetCenterX - (textWidth / 2)));
  const targetY = anchor ? anchor.baselineY + (Number(offsetY) || 12) : (Number(fallbackY) || 326);
  const y = Math.max(0, Math.min(page.getHeight() - size, targetY));
  page.drawText(signatureName, {
    x, y, size, font, color: rgb(0.08, 0.08, 0.08),
  });
  await fsp.writeFile(destination, await document.save());
  return { anchorFound: Boolean(anchor), page: (anchor?.pageIndex ?? 0) + 1, x, y };
}
