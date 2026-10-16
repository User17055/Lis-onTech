import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { chromium } from 'playwright';
import { stampGroomingPdf } from './grooming-pdf.js';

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
const normalized = (value) => clean(value).toLocaleUpperCase('pt-BR')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const safeFilePart = (value, fallback) => normalized(value)
  .replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70) || fallback;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (env('SIMPLESVET_GROOMING_ENABLED', '0') !== '1') {
  console.log('OS_BANHO_TOSA desativada (SIMPLESVET_GROOMING_ENABLED=0)');
  process.exit(0);
}
const queueUrl = required('SIMPLESVET_SALES_QUEUE_URL');
const apiToken = required('API_BEARER_TOKEN');
const runMode = env('SIMPLESVET_GROOMING_MODE', process.platform === 'win32' ? 'local' : 'server').toLowerCase();
if (!['local', 'server'].includes(runMode)) throw new Error('SIMPLESVET_GROOMING_MODE deve ser local ou server');
if (runMode === 'local' && process.platform !== 'win32') throw new Error('O modo local exige Windows conectado a impressora');
const outputDir = path.resolve(env('SIMPLESVET_GROOMING_PDF_DIR', path.join(root, 'storage', 'grooming-os')));
const stateDir = path.join(outputDir, '.state');
const retentionHours = Math.max(1, Number(env('SIMPLESVET_GROOMING_RETENTION_HOURS', '48')) || 48);
const availableStatuses = env('SIMPLESVET_GROOMING_AVAILABLE_STATUSES', 'AGENDADO,CONFIRMADO')
  .split(',').map(normalized).filter(Boolean);
const areaName = normalized(env('SIMPLESVET_GROOMING_AREA_NAME', 'BANHO E TOSA'));
const excludedProfessionals = env('SIMPLESVET_GROOMING_EXCLUDED_PROFESSIONALS', 'CIRURGIA,CIRURGIAS,ATENDIMENTO 24,ATENDIMENTO 24HS')
  .split(',').map(normalized).filter(Boolean);
const documentName = env('SIMPLESVET_GROOMING_DOCUMENT_NAME', 'O.S. BANHO E TOSA');
const printEnabled = env('SIMPLESVET_GROOMING_PRINT_ENABLED', '1') === '1';
const maxItems = Math.max(0, Number(env('SIMPLESVET_GROOMING_MAX_ITEMS', '0')) || 0);
const maxWaitMinutes = Math.max(5, Number(env('SIMPLESVET_GROOMING_MAX_WAIT_MINUTES', '180')) || 180);
const pollSeconds = Math.max(5, Number(env('SIMPLESVET_GROOMING_POLL_SECONDS', '15')) || 15);
const runDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());
const stateFile = path.join(stateDir, `${runDay}.json`);
const scheduledFileParts = (value) => {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return { day: runDay, time: 'SEM-HORARIO' };
  const parts = Object.fromEntries(new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}-${parts.minute}` };
};

const groomingQueueKey = (name, area) => createHash('sha256')
  .update(`${normalized(area)}|${normalized(name)}`).digest('hex');

async function api(body) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(queueUrl, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-API-Key': apiToken },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(40000),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.ok !== true) {
        throw new Error(`Coordenador SimplesVet HTTP ${response.status}: ${clean(result.error || 'resposta invalida')}`);
      }
      return result;
    } catch (error) {
      lastError = error;
      if (attempt < 4) await sleep(attempt * 2000);
    }
  }
  throw lastError;
}

async function acquireAccount() {
  const deadline = Date.now() + maxWaitMinutes * 60000;
  while (Date.now() < deadline) {
    const result = await api({ action: 'grooming_request' });
    if (result.state === 'acquired' && result.lease_token) return result.lease_token;
    console.log(`OS_BANHO_TOSA aguardando caixa active=${result.active ?? 0} queued=${result.queued ?? 0}`);
    await sleep(pollSeconds * 1000);
  }
  throw new Error(`Tempo limite de ${maxWaitMinutes} minutos aguardando a fila do caixa`);
}

async function loadState() {
  await fsp.mkdir(stateDir, { recursive: true });
  try {
    return JSON.parse(await fsp.readFile(stateFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { date: runDay, appointments: {} };
  }
}

async function saveState(state) {
  const temp = `${stateFile}.${process.pid}.tmp`;
  await fsp.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await fsp.rename(temp, stateFile);
}

async function purgeOldFiles() {
  await fsp.mkdir(outputDir, { recursive: true });
  const cutoff = Date.now() - retentionHours * 3600000;
  for (const dir of [outputDir, stateDir]) {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile()) continue;
      const target = path.join(dir, entry.name);
      const stat = await fsp.stat(target).catch(() => null);
      if (stat && stat.mtimeMs < cutoff) await fsp.unlink(target).catch(() => undefined);
    }
  }
}

async function login(page, account) {
  await page.goto(required('SIMPLESVET_LOGIN_URL'), { waitUntil: 'domcontentloaded', timeout: 90000 });
  if (page.url().includes('/login/')) {
    const usernameSelector = env('SIMPLESVET_USERNAME_SELECTOR')
      || '#l_usu_var_email, input[name="usuario"], input[name="username"], input[type="email"]';
    const passwordSelector = env('SIMPLESVET_PASSWORD_SELECTOR')
      || '#l_usu_var_senha, input[name="senha"], input[name="password"], input[type="password"]';
    await page.locator(usernameSelector).first().fill(account.username);
    await page.locator(passwordSelector).first().fill(account.password);
    const submit = env('SIMPLESVET_SUBMIT_SELECTOR');
    if (submit) await page.locator(submit).first().click();
    else await page.locator('#btn_login').or(page.getByRole('button', { name: /entrar|acessar|login/i })).first().click();
    await page.waitForURL((url) => !url.pathname.startsWith('/login/'), { waitUntil: 'domcontentloaded', timeout: 60000 });
  }
  if (account.unit_name) {
    const selects = page.locator('select');
    for (let index = 0; index < await selects.count(); index++) {
      const select = selects.nth(index);
      const found = await select.locator('option').allTextContents()
        .then((items) => items.some((item) => clean(item) === clean(account.unit_name))).catch(() => false);
      if (found) {
        await select.selectOption({ label: account.unit_name });
        await page.waitForLoadState('domcontentloaded').catch(() => undefined);
        break;
      }
    }
  }
}

function parseMoney(value) {
  let text = clean(value).replace(/[^\d,.-]/g, '');
  if (text.includes(',') && text.includes('.')) text = text.replace(/\./g, '').replace(',', '.');
  else text = text.replace(',', '.');
  return Number(text);
}

async function stampPdf(source, destination, professional) {
  const configuredFont = env('SIMPLESVET_GROOMING_FONT_PATH', 'C:\\Windows\\Fonts\\segoepr.ttf');
  const result = await stampGroomingPdf({
    source,
    destination,
    professional,
    fontPath: configuredFont,
    fontSize: env('SIMPLESVET_GROOMING_FONT_SIZE', '20'),
    maxWidth: env('SIMPLESVET_GROOMING_SIGNATURE_MAX_WIDTH', '190'),
    fallbackY: env('SIMPLESVET_GROOMING_SIGNATURE_Y', '326'),
    offsetY: env('SIMPLESVET_GROOMING_SIGNATURE_OFFSET_Y', '12'),
    label: env('SIMPLESVET_GROOMING_SIGNATURE_LABEL', 'TOSADORA'),
  });
  if (!result.anchorFound) console.warn('OS_BANHO_TOSA aviso: texto TOSADORA nao localizado; usando posicao de reserva');
}

async function printPdf(pdfPath) {
  const script = path.join(root, 'scripts', 'print_pdf.ps1');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-PdfPath', pdfPath];
  const viewer = env('SIMPLESVET_GROOMING_PDF_VIEWER');
  const printer = env('SIMPLESVET_GROOMING_PRINTER_NAME');
  if (viewer) args.push('-ViewerPath', viewer);
  if (printer) args.push('-PrinterName', printer);
  await execFileAsync('powershell.exe', args, { timeout: 120000, windowsHide: true });
}

async function enqueuePdf(pdfPath, professional, dedupeKey) {
  const pdfBytes = await fsp.readFile(pdfPath);
  const result = await api({
    action: 'grooming_print_enqueue',
    dedupe_key: dedupeKey,
    professional,
    file_name: path.basename(pdfPath),
    pdf_base64: pdfBytes.toString('base64'),
    retention_hours: retentionHours,
  });
  return result.job_id;
}

async function selectDocument(page) {
  const selector = env('SIMPLESVET_GROOMING_DOCUMENT_SELECT_SELECTOR');
  if (!selector) {
    await page.getByText(documentName, { exact: true }).last().click();
    return;
  }
  const field = page.locator(selector).first();
  const tag = await field.evaluate((element) => element.tagName.toLowerCase());
  if (tag === 'select') await field.selectOption({ label: documentName });
  else {
    await field.click();
    await page.getByText(documentName, { exact: true }).last().click();
  }
}

async function captureGeneratedPdf(page) {
  const downloadPromise = page.waitForEvent('download', { timeout: 60000 })
    .then((download) => ({ kind: 'download', download }));
  const popupPromise = page.waitForEvent('popup', { timeout: 60000 })
    .then((popup) => ({ kind: 'popup', popup }));
  const generated = await Promise.any([downloadPromise, popupPromise]);

  if (generated.kind === 'download') {
    const downloadedPath = await generated.download.path();
    if (!downloadedPath) throw new Error('Download da O.S. nao ficou disponivel');
    return fsp.readFile(downloadedPath);
  }

  const popup = generated.popup;
  await popup.waitForLoadState('domcontentloaded', { timeout: 60000 }).catch(() => undefined);
  await popup.waitForURL((url) => url.href !== 'about:blank', { timeout: 60000 }).catch(() => undefined);
  const pdfUrl = popup.url();
  if (!pdfUrl || pdfUrl === 'about:blank') throw new Error('A aba da O.S. abriu sem endereco do PDF');
  const response = await page.context().request.get(pdfUrl, { timeout: 60000 });
  if (!response.ok()) throw new Error(`Falha ao baixar O.S. HTTP ${response.status()}`);
  const body = await response.body();
  if (body.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('A resposta do documento nao e um PDF valido');
  }
  await popup.close().catch(() => undefined);
  return body;
}

async function capturePrimaryCommandPdf(page) {
  await page.locator(required('SIMPLESVET_GROOMING_PRIMARY_PRINT_SELECTOR')).first().click();
  const confirmSelector = env('SIMPLESVET_GROOMING_PRIMARY_CONFIRM_SELECTOR') || '#imprimir-opcoes-btn';
  const confirm = page.locator(confirmSelector).first();
  await confirm.waitFor({ state: 'visible', timeout: 60000 });

  const selections = [
    ['formato', env('SIMPLESVET_GROOMING_PRIMARY_FORMAT', 'A4')],
    ['n', env('SIMPLESVET_GROOMING_PRIMARY_COPIES', '1')],
    ['valor', env('SIMPLESVET_GROOMING_PRIMARY_SHOW_VALUES', 'S')],
  ];
  for (const [name, value] of selections) {
    const option = page.locator(`#opcoes-imprimir-form input[name="${name}"][value="${value}"]`).first();
    if (await option.count()) await option.check();
  }

  await page.evaluate(() => {
    window.__groomingCommandUrl = '';
    window.__groomingOriginalOpen = window.open;
    window.open = (url) => {
      window.__groomingCommandUrl = new URL(url, window.location.href).href;
      return null;
    };
  });
  let commandUrl = '';
  try {
    await confirm.click();
    await page.waitForFunction(() => Boolean(window.__groomingCommandUrl), null, { timeout: 30000 });
    commandUrl = await page.evaluate(() => window.__groomingCommandUrl);
  } finally {
    await page.evaluate(() => {
      if (window.__groomingOriginalOpen) window.open = window.__groomingOriginalOpen;
      delete window.__groomingOriginalOpen;
      delete window.__groomingCommandUrl;
    }).catch(() => undefined);
  }
  if (!commandUrl) throw new Error('O SimplesVet nao informou o endereco da comanda');
  const response = await page.context().request.get(commandUrl, { timeout: 60000 });
  if (!response.ok()) throw new Error(`Falha ao baixar a comanda HTTP ${response.status()}`);
  const body = await response.body();
  if (body.subarray(0, 5).toString('ascii') !== '%PDF-') throw new Error('A comanda gerada nao e um PDF valido');

  const closeSelector = env('SIMPLESVET_GROOMING_PRIMARY_CLOSE_SELECTOR', '#imprimir-opcoes .sv-navigation.pull-right');
  if (closeSelector) {
    const closeButton = page.locator(closeSelector).first();
    if (await closeButton.count()) {
      await closeButton.click().catch(() => undefined);
      await page.waitForTimeout(500);
    }
  }
  return body;
}

async function closeAppointment(page) {
  await page.locator(required('SIMPLESVET_GROOMING_CLOSE_SELECTOR')).first().click();
  await page.locator(required('SIMPLESVET_GROOMING_COLUMN_SELECTOR')).first()
    .waitFor({ state: 'visible', timeout: 30000 });
}

async function processAppointment(page, professional, card, key, state, scheduledAt = '') {
  state.appointments[key] = {
    status: 'processing', professional, scheduled_at: scheduledAt, started_at: new Date().toISOString(),
  };
  await saveState(state);
  try {
    const openSelector = env('SIMPLESVET_GROOMING_OPEN_SELECTOR');
    if (openSelector) await card.locator(openSelector).first().click();
    else await card.click();

    const servicePriceSelector = required('SIMPLESVET_GROOMING_SERVICE_PRICE_SELECTOR');
    await page.locator(servicePriceSelector).first().waitFor({ state: 'visible', timeout: 30000 });

    const assignedProfessionalSelector = env('SIMPLESVET_GROOMING_ASSIGNED_PROFESSIONAL_SELECTOR');
    if (assignedProfessionalSelector) {
      const assigned = clean(await page.locator(assignedProfessionalSelector).first().textContent());
      if (assigned) professional = assigned;
    }

    const petLink = page.locator(required('SIMPLESVET_GROOMING_PET_LINK_SELECTOR')).first();
    const petName = clean(await petLink.textContent()).replace(/^animal\s*:?\s*/i, '') || 'PET-NAO-INFORMADO';
    const safePet = safeFilePart(petName, 'PET-NAO-INFORMADO');
    const safeProfessional = safeFilePart(professional, 'TOSADORA-NAO-INFORMADA');
    const schedule = scheduledFileParts(scheduledAt);
    state.appointments[key] = { ...state.appointments[key], professional, pet_name: petName };
    await saveState(state);

    const prices = await page.locator(servicePriceSelector).allTextContents();
    if (!prices.length) throw new Error('Nenhum valor de servico encontrado na ficha');
    const values = prices.map(parseMoney);
    if (values.some((value) => !Number.isFinite(value))) throw new Error(`Valor de servico invalido: ${prices.join(', ')}`);

    if (values.some((value) => Math.abs(value - 0.01) > 0.0001)) {
      const commandBytes = await capturePrimaryCommandPdf(page);
      const commandSuffix = randomUUID().slice(0, 8);
      const commandDestination = path.join(outputDir,
        `${safePet}_COMANDA_${safeProfessional}_${schedule.day}_${schedule.time}_${commandSuffix}.pdf`);
      await fsp.writeFile(commandDestination, commandBytes);
      state.appointments[key] = {
        ...state.appointments[key], command_pdf: commandDestination,
        command_status: printEnabled ? (runMode === 'server' ? 'queueing' : 'printing') : 'generated',
      };
      await saveState(state);
      if (printEnabled) {
        if (runMode === 'server') {
          const commandDedupeKey = createHash('sha256').update(`${key}|command`).digest('hex');
          const commandPrintJobId = await enqueuePdf(commandDestination, professional, commandDedupeKey);
          state.appointments[key] = {
            ...state.appointments[key], command_status: 'queued_for_print', command_print_job_id: commandPrintJobId,
          };
        } else {
          await printPdf(commandDestination);
          state.appointments[key] = { ...state.appointments[key], command_status: 'printed' };
        }
        await saveState(state);
      }
      console.log(`OS_BANHO_TOSA_COMANDA_OK profissional="${professional}" arquivo="${path.basename(commandDestination)}" destino=${printEnabled ? runMode : 'somente-pdf'}`);
    }

    const clientPopupPromise = page.waitForEvent('popup', { timeout: 30000 }).catch(() => null);
    await petLink.click();
    const clientPage = await clientPopupPromise;
    if (!clientPage) throw new Error('A ficha do animal nao abriu em uma nova janela');
    await clientPage.waitForLoadState('domcontentloaded', { timeout: 60000 });
    state.appointments[key] = { ...state.appointments[key], client_url: clientPage.url() };
    await saveState(state);
    const timelineSelector = env('SIMPLESVET_GROOMING_DOCUMENT_TIMELINE_SELECTOR', '.timeline.documento');
    await clientPage.locator(required('SIMPLESVET_GROOMING_DOCUMENT_TAB_SELECTOR')).first()
      .waitFor({ state: 'visible', timeout: 60000 });
    await clientPage.locator(required('SIMPLESVET_GROOMING_DOCUMENT_TAB_SELECTOR')).first().click();
    await clientPage.waitForTimeout(1500);
    const beforeDocumentIds = await clientPage.locator(timelineSelector)
      .evaluateAll((items) => items.map((item) => item.id).filter(Boolean));
    state.appointments[key] = { ...state.appointments[key], before_document_ids: beforeDocumentIds };
    await saveState(state);
    await selectDocument(clientPage);

    const readySelector = env('SIMPLESVET_GROOMING_DOCUMENT_READY_SELECTOR', '#divDocumento');
    await clientPage.locator(readySelector).first().waitFor({ state: 'visible', timeout: 30000 });
    await clientPage.locator(env('SIMPLESVET_GROOMING_DOCUMENT_SAVE_SELECTOR', '#btn_salvar_ado')).first().click();
    const saveConfirmation = clientPage.locator(env('SIMPLESVET_GROOMING_DOCUMENT_CONFIRM_SELECTOR', '.modal:visible .btn.green'))
      .filter({ hasText: /^Ok$/ }).last();
    if (await saveConfirmation.waitFor({ state: 'visible', timeout: 7000 }).then(() => true).catch(() => false)) {
      await saveConfirmation.click();
    }
    let afterDocumentIds = [];
    let savedDocumentId = '';
    const documentDeadline = Date.now() + 20000;
    while (Date.now() < documentDeadline && !savedDocumentId) {
      await clientPage.waitForTimeout(1000);
      afterDocumentIds = await clientPage.locator(timelineSelector)
        .evaluateAll((items) => items.map((item) => item.id).filter(Boolean));
      savedDocumentId = afterDocumentIds.find((id) => !beforeDocumentIds.includes(id)) || '';
    }
    state.appointments[key] = { ...state.appointments[key], after_document_ids: afterDocumentIds };
    await saveState(state);
    if (!savedDocumentId) throw new Error('O documento foi salvo, mas nao apareceu no historico do animal');
    state.appointments[key] = { ...state.appointments[key], document_id: savedDocumentId };
    await saveState(state);
    await clientPage.locator(`[id="${savedDocumentId}"]`).click();
    await clientPage.locator(required('SIMPLESVET_GROOMING_DOCUMENT_GENERATE_SELECTOR')).first()
      .waitFor({ state: 'visible', timeout: 30000 });
    await clientPage.waitForTimeout(2000);

    const pdfPromise = captureGeneratedPdf(clientPage);
    await clientPage.locator(required('SIMPLESVET_GROOMING_DOCUMENT_GENERATE_SELECTOR')).first().click();
    const pdfBytes = await pdfPromise;
    const printConfirmation = clientPage.locator(env('SIMPLESVET_GROOMING_DOCUMENT_CONFIRM_SELECTOR', '.modal:visible .btn.green'))
      .filter({ hasText: /^Ok$/ }).last();
    if (await printConfirmation.waitFor({ state: 'visible', timeout: 7000 }).then(() => true).catch(() => false)) {
      await printConfirmation.click();
    }

    const suffix = randomUUID().slice(0, 8);
    const destination = path.join(outputDir,
      `${safePet}_OS_${safeProfessional}_${schedule.day}_${schedule.time}_${suffix}.pdf`);
    const source = path.join(outputDir, `.${suffix}.source.pdf`);
    await fsp.writeFile(source, pdfBytes);
    try {
      await stampPdf(source, destination, professional);
    } finally {
      await fsp.unlink(source).catch(() => undefined);
    }

    state.appointments[key] = { ...state.appointments[key], status: printEnabled ? (runMode === 'server' ? 'queueing' : 'printing') : 'generated', pdf: destination };
    await saveState(state);
    if (printEnabled) {
      if (runMode === 'server') {
        const printJobId = await enqueuePdf(destination, professional, key);
        state.appointments[key] = { ...state.appointments[key], status: 'queued_for_print', print_job_id: printJobId, completed_at: new Date().toISOString() };
      } else {
        await printPdf(destination);
        state.appointments[key] = { ...state.appointments[key], status: 'printed', completed_at: new Date().toISOString() };
      }
      await saveState(state);
    }
    console.log(`OS_BANHO_TOSA_OK profissional="${professional}" arquivo="${path.basename(destination)}" destino=${printEnabled ? runMode : 'somente-pdf'}`);
    await clientPage.close().catch(() => undefined);
    await closeAppointment(page);
  } catch (error) {
    const canRetryQueue = runMode === 'server'
      && ['queueing', 'pending_print_queue'].includes(state.appointments[key]?.status)
      && state.appointments[key]?.pdf;
    state.appointments[key] = {
      ...state.appointments[key], status: canRetryQueue ? 'pending_print_queue' : 'manual_review', error: clean(error?.message || error),
      failed_at: new Date().toISOString(),
    };
    await saveState(state);
    throw error;
  }
}

async function discoverQueues(page) {
  const queues = [];
  const columns = page.locator(required('SIMPLESVET_GROOMING_COLUMN_SELECTOR'));
  for (let index = 0; index < await columns.count(); index++) {
    const column = columns.nth(index);
    const name = clean(await column.locator(required('SIMPLESVET_GROOMING_PROFESSIONAL_NAME_SELECTOR')).first().textContent().catch(() => ''));
    const areaSelector = env('SIMPLESVET_GROOMING_AREA_SELECTOR');
    const area = areaSelector
      ? clean(await column.locator(areaSelector).first().textContent().catch(() => ''))
      : '';
    if (name) queues.push({ name, area });
  }
  return [...new Map(queues.map((queue) => [groomingQueueKey(queue.name, queue.area), queue])).values()];
}

async function findNext(page, state, queuePolicy) {
  const columns = page.locator(required('SIMPLESVET_GROOMING_COLUMN_SELECTOR'));
  for (let columnIndex = 0; columnIndex < await columns.count(); columnIndex++) {
    const column = columns.nth(columnIndex);
    const areaSelector = env('SIMPLESVET_GROOMING_AREA_SELECTOR');
    const area = areaSelector
      ? clean(await column.locator(areaSelector).first().textContent().catch(() => ''))
      : '';
    const professional = clean(await column.locator(required('SIMPLESVET_GROOMING_PROFESSIONAL_NAME_SELECTOR')).first().textContent());
    const normalizedProfessional = normalized(professional);
    const policy = queuePolicy.get(groomingQueueKey(professional, area));
    const fallbackBlocked = excludedProfessionals.some((excluded) => normalizedProfessional === excluded || normalizedProfessional.includes(excluded));
    const enabled = policy ? policy.enabled === true : normalized(area) === areaName && !fallbackBlocked;
    if (!enabled) {
      console.log(`OS_BANHO_TOSA fila desativada profissional="${professional}" area="${area}"`);
      continue;
    }
    const cards = column.locator(required('SIMPLESVET_GROOMING_APPOINTMENT_SELECTOR'));
    const candidates = [];
    for (let cardIndex = 0; cardIndex < await cards.count(); cardIndex++) {
      const card = cards.nth(cardIndex);
      const statusSelector = env('SIMPLESVET_GROOMING_STATUS_SELECTOR');
      const classNames = normalized(await card.getAttribute('class') || '').split(' ');
      const status = statusSelector
        ? normalized(await card.locator(statusSelector).first().textContent())
        : availableStatuses.find((candidate) => classNames.includes(candidate));
      if (!availableStatuses.some((candidate) => status === candidate || classNames.includes(candidate))) continue;
      const identityAttribute = env('SIMPLESVET_GROOMING_APPOINTMENT_ID_ATTRIBUTE', 'data-id');
      const identity = await card.getAttribute(identityAttribute) || clean(await card.innerText());
      const key = createHash('sha256').update(`${runDay}|${professional}|${identity}`).digest('hex');
      if (state.appointments[key]) continue;
      const startAttribute = env('SIMPLESVET_GROOMING_START_ATTRIBUTE', 'data-timestart');
      const scheduledAt = clean(await card.getAttribute(startAttribute) || '');
      const timestamp = Date.parse(scheduledAt);
      const position = await card.boundingBox();
      candidates.push({
        professional,
        cardIndex,
        key,
        scheduledAt,
        timestamp: Number.isFinite(timestamp) ? timestamp : Number.MAX_SAFE_INTEGER,
        top: position?.y ?? Number.MAX_SAFE_INTEGER,
      });
    }
    candidates.sort((left, right) => left.timestamp - right.timestamp
      || left.top - right.top
      || left.cardIndex - right.cardIndex);
    if (candidates.length) {
      const selected = candidates[0];
      return { ...selected, card: cards.nth(selected.cardIndex) };
    }
  }
  return null;
}

let browser;
let leaseToken = '';
let heartbeat;
let completed = false;
try {
  await purgeOldFiles();
  leaseToken = await acquireAccount();
  console.log('OS_BANHO_TOSA conta Bot Chico reservada; caixa pausado');
  let leaseError = null;
  heartbeat = setInterval(() => {
    api({ action: 'grooming_heartbeat', lease_token: leaseToken })
      .catch((error) => { leaseError = error; });
  }, 120000);

  const remoteConfig = await api({ action: 'config' });
  if (!remoteConfig.configured || !remoteConfig.settings) throw new Error('Conta Bot Chico nao configurada no painel');
  const browserOptions = {
    headless: env('SIMPLESVET_GROOMING_HEADLESS', runMode === 'server' ? '1' : '0') === '1',
    args: runMode === 'local' ? ['--kiosk-printing'] : ['--no-sandbox'],
  };
  const browserChannel = env('SIMPLESVET_GROOMING_BROWSER_CHANNEL');
  if (browserChannel && runMode === 'local') browserOptions.channel = browserChannel;
  browser = await chromium.launch(browserOptions);
  const context = await browser.newContext({ locale: 'pt-BR', acceptDownloads: true });
  const page = await context.newPage();
  await login(page, remoteConfig.settings);
  await page.goto(required('SIMPLESVET_GROOMING_SCHEDULE_URL'), { waitUntil: 'domcontentloaded', timeout: 90000 });
  const todaySelector = env('SIMPLESVET_GROOMING_TODAY_SELECTOR');
  if (todaySelector) await page.locator(todaySelector).first().click();
  await page.locator(required('SIMPLESVET_GROOMING_COLUMN_SELECTOR')).first().waitFor({ state: 'visible', timeout: 60000 });

  const discoveredQueues = await discoverQueues(page);
  const syncedQueues = await api({ action: 'grooming_queues_sync', queues: discoveredQueues });
  const queuePolicy = new Map((syncedQueues.queues || []).map((queue) => [queue.queue_key, queue]));
  console.log(`OS_BANHO_TOSA filas sincronizadas total=${discoveredQueues.length} ativas=${[...queuePolicy.values()].filter((queue) => queue.enabled).length}`);

  if (env('SIMPLESVET_GROOMING_DISCOVERY_ONLY', '0') === '1') {
    completed = true;
    console.log('OS_BANHO_TOSA descoberta concluida; nenhum documento foi gerado');
  } else {

    const state = await loadState();
    for (const [appointmentKey, appointment] of Object.entries(state.appointments)) {
      if (appointment?.status !== 'pending_print_queue' || !appointment.pdf) continue;
      const printJobId = await enqueuePdf(appointment.pdf, appointment.professional || '', appointmentKey);
      state.appointments[appointmentKey] = {
        ...appointment, status: 'queued_for_print', print_job_id: printJobId,
        completed_at: new Date().toISOString(), error: null,
      };
      await saveState(state);
    }
    let processed = 0;
    while (true) {
      if (leaseError) throw leaseError;
      const next = await findNext(page, state, queuePolicy);
      if (!next) break;
      console.log(`OS_BANHO_TOSA proximo profissional="${next.professional}" horario="${next.scheduledAt || 'nao informado'}"`);
      await processAppointment(page, next.professional, next.card, next.key, state, next.scheduledAt);
      processed++;
      await api({ action: 'grooming_heartbeat', lease_token: leaseToken });
      if (maxItems && processed >= maxItems) break;
    }
    completed = true;
    console.log(`OS_BANHO_TOSA_FINALIZADA total=${processed}`);
  }
} finally {
  if (heartbeat) clearInterval(heartbeat);
  if (browser) await browser.close().catch(() => undefined);
  if (leaseToken) {
    try {
      await api({ action: 'grooming_release', lease_token: leaseToken, success: completed });
      if (completed) console.log('OS_BANHO_TOSA OK; caixa liberado');
      else console.error('OS_BANHO_TOSA terminou com erro; caixa liberado');
    } catch (releaseError) {
      console.error(`OS_BANHO_TOSA nao conseguiu liberar a conta: ${clean(releaseError?.message || releaseError)}; a reserva expirara automaticamente`);
    }
  }
}
