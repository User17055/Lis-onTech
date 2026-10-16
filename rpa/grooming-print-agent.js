import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
dotenv.config({ path: process.env.LISON_ENV_FILE || path.join(root, 'secure', 'config.env') });

const env = (name, fallback = '') => String(process.env[name] ?? fallback).trim();
const required = (name) => {
  const value = env(name);
  if (!value) throw new Error(`${name} nao configurada`);
  return value;
};
const clean = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.platform !== 'win32') throw new Error('O agente de impressao deve rodar no Windows da loja');

const queueUrl = required('SIMPLESVET_SALES_QUEUE_URL');
const apiToken = required('API_BEARER_TOKEN');
const outputDir = path.resolve(env('SIMPLESVET_GROOMING_PDF_DIR', path.join(root, 'storage', 'grooming-os')));
const receiptDir = path.join(outputDir, '.printed');
const pollSeconds = Math.max(5, Number(env('SIMPLESVET_GROOMING_PRINT_POLL_SECONDS', '15')) || 15);
const retentionHours = Math.max(1, Number(env('SIMPLESVET_GROOMING_RETENTION_HOURS', '48')) || 48);
const agentName = clean(env('SIMPLESVET_GROOMING_PRINT_AGENT_NAME', `${os.hostname()}-${process.env.USERNAME || 'Windows'}`));

async function api(body) {
  const response = await fetch(queueUrl, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-API-Key': apiToken },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok !== true) throw new Error(`Fila de impressao HTTP ${response.status}: ${clean(result.error || 'resposta invalida')}`);
  return result;
}

async function printPdf(pdfPath) {
  const script = path.join(root, 'scripts', 'print_pdf.ps1');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-PdfPath', pdfPath];
  const viewer = env('SIMPLESVET_GROOMING_PDF_VIEWER');
  const printer = env('SIMPLESVET_GROOMING_PRINTER_NAME');
  if (viewer) args.push('-ViewerPath', viewer);
  if (printer) args.push('-PrinterName', printer);
  const result = await execFileAsync('powershell.exe', args, { timeout: 120000, windowsHide: true });
  const output = clean(result.stdout);
  if (!output.includes('IMPRESSAO_CONFIRMADA')) {
    throw new Error(`O Windows nao confirmou o envio para a impressora: ${output || 'sem resposta'}`);
  }
  return { printer: printer || 'Impressora padrao', verification: 'windows_spooler_completed' };
}

async function purgeLocalFiles() {
  await fsp.mkdir(outputDir, { recursive: true });
  const cutoff = Date.now() - retentionHours * 3600000;
  for (const entry of await fsp.readdir(outputDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.pdf') continue;
    const target = path.join(outputDir, entry.name);
    const stat = await fsp.stat(target).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fsp.unlink(target).catch(() => undefined);
  }
  await fsp.mkdir(receiptDir, { recursive: true });
  for (const entry of await fsp.readdir(receiptDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    const target = path.join(receiptDir, entry.name);
    const stat = await fsp.stat(target).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fsp.unlink(target).catch(() => undefined);
  }
}

await purgeLocalFiles();
console.log(`AGENTE_IMPRESSAO_ATIVO nome="${agentName}" intervalo=${pollSeconds}s`);
let standbyAgent = '';
while (true) {
  try {
    const configuredPrinter = env('SIMPLESVET_GROOMING_PRINTER_NAME');
    const result = await api({ action: 'grooming_print_claim', agent: agentName, printer: configuredPrinter });
    if (result.standby) {
      const active = clean(result.active_agent || 'outro computador');
      if (standbyAgent !== active) console.log(`AGENTE_IMPRESSAO_ESPERA ativo="${active}"`);
      standbyAgent = active;
      await sleep(pollSeconds * 1000);
      continue;
    }
    if (standbyAgent) console.log('AGENTE_IMPRESSAO_ASSUMIU_FILA');
    standbyAgent = '';
    const job = result.job;
    if (!job) {
      await sleep(pollSeconds * 1000);
      continue;
    }
    const bytes = Buffer.from(String(job.pdf_base64 || ''), 'base64');
    if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-') throw new Error(`PDF invalido no trabalho ${job.id}`);
    const safeName = path.basename(clean(job.file_name) || `os-banho-tosa-${job.id}.pdf`).replace(/[^a-zA-Z0-9._-]+/g, '-');
    const destination = path.join(outputDir, `${job.id}-${safeName}`);
    const receipt = path.join(receiptDir, `${job.id}.ok`);
    await fsp.mkdir(outputDir, { recursive: true });
    await fsp.writeFile(destination, bytes);
    try {
      const alreadyPrinted = await fsp.access(receipt).then(() => true).catch(() => false);
      let confirmation = { printer: configuredPrinter || 'Impressora padrao', verification: 'local_receipt' };
      if (!alreadyPrinted) {
        confirmation = await printPdf(destination);
        await fsp.mkdir(receiptDir, { recursive: true });
        await fsp.writeFile(receipt, `${new Date().toISOString()}\n`, 'utf8');
      }
      await api({
        action: 'grooming_print_complete',
        id: job.id,
        lease_token: job.lease_token,
        printer: confirmation.printer,
        verification: confirmation.verification,
      });
      console.log(`IMPRESSAO_OK id=${job.id} arquivo="${path.basename(destination)}" repetida=${alreadyPrinted}`);
    } catch (error) {
      const message = clean(error?.message || error);
      await api({
        action: 'grooming_print_fail', id: job.id, lease_token: job.lease_token,
        error: message.replace('[REVISAO_MANUAL]', '').trim(),
        manual_review: message.includes('[REVISAO_MANUAL]'),
      }).catch(() => undefined);
      console.error(`IMPRESSAO_ERRO id=${job.id} erro="${clean(error?.message || error)}"`);
    }
    await purgeLocalFiles();
  } catch (error) {
    console.error(`AGENTE_IMPRESSAO_ERRO ${clean(error?.message || error)}`);
    await sleep(pollSeconds * 1000);
  }
}
