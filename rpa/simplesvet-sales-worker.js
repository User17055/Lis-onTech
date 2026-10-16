import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const envFile = process.env.LISON_ENV_FILE || path.join(root, 'secure', 'config.env');
dotenv.config({ path: envFile });

const env = (name, fallback = '') => String(process.env[name] ?? fallback).trim();
const required = (name) => {
  const value = env(name);
  if (!value) throw new Error(`${name} nao configurada`);
  return value;
};
const clean = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
const digits = (value) => String(value ?? '').replace(/\D/g, '');
const moneyNumber = (value) => {
  let text = String(value ?? '').replace(/[^\d,.-]/g, '');
  if (text.includes(',') && text.includes('.')) text = text.replace(/\./g, '').replace(',', '.');
  else if (text.includes(',')) text = text.replace(',', '.');
  return Number(text);
};
const normalizedName = (value) => clean(value).toLocaleUpperCase('pt-BR')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');

if (env('SIMPLESVET_SALES_ENABLED', '0') !== '1') {
  console.log('VENDAS_SV desativadas (SIMPLESVET_SALES_ENABLED=0)');
  process.exit(0);
}

const queueUrl = required('SIMPLESVET_SALES_QUEUE_URL');
const apiToken = required('API_BEARER_TOKEN');
// 0 (padrao) processa enquanto houver fatura na fila; um numero limita a execucao.
const batchSize = Math.max(0, Number(env('SIMPLESVET_SALES_BATCH_SIZE', '0')) || 0) || Infinity;
const pauseMs = Math.max(0, Number(env('SIMPLESVET_SALES_PAUSE_SECONDS', '10')) || 0) * 1000;
let stopRequested = false;
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => {
    if (stopRequested) process.exit(1); // segundo sinal: sai na hora
    stopRequested = true;
    console.log(`VENDAS_SV ${signal} recebido; termina a venda atual e encerra`);
  });
}
const salesStillEnabled = () => {
  try {
    return String(dotenv.parse(fs.readFileSync(envFile)).SIMPLESVET_SALES_ENABLED ?? '').trim() === '1';
  } catch {
    return true; // sem conseguir ler o arquivo, mantem o estado do inicio da execucao
  }
};
const sessionAttempts = Math.max(1, Math.min(3, Number(env('SIMPLESVET_SALES_SESSION_ATTEMPTS', '3')) || 3));
const receiptAttempts = 3;
// Faturas que falharam sem criar venda voltam sozinhas para a fila, ate N rodadas, com intervalo.
const autoRetryCycles = Math.max(0, Number(env('SIMPLESVET_SALES_AUTO_RETRY_CYCLES', '3')) || 0);
const autoRetryMs = Math.max(1, Number(env('SIMPLESVET_SALES_AUTO_RETRY_MINUTES', '10')) || 10) * 60000;
const retryFile = path.join(here, 'data', 'sales-auto-retry.json');
const loadRetries = () => {
  try {
    return JSON.parse(fs.readFileSync(retryFile, 'utf8'));
  } catch {
    return {};
  }
};
const saveRetries = (state) => {
  try {
    fs.writeFileSync(retryFile, JSON.stringify(state, null, 1));
  } catch (error) {
    console.error(`VENDA_SV_RETENTATIVA_ERRO ${clean(error?.message || error)}`);
  }
};
let salesAccount = null;

async function queueRequest(body) {
  const response = await fetch(queueUrl, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-API-Key': apiToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(40000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok !== true) {
    throw new Error(`Fila Lis-onTech HTTP ${response.status}: ${clean(result.error || 'resposta invalida')}`);
  }
  return result;
}

async function selectConfigured(locator, value) {
  if (!value) return;
  const tag = await locator.evaluate((element) => element.tagName.toLowerCase());
  if (tag === 'select') {
    // Procura a opcao pelo valor ou pelo texto antes de selecionar: tentar um e cair no outro
    // custava 30 s de espera a cada venda quando a opcao era achada pelo texto.
    const optionValue = await locator.evaluate((select, wanted) => {
      const option = [...select.options].find((item) => item.value === wanted)
        || [...select.options].find((item) => item.textContent.trim() === wanted);
      return option ? option.value : null;
    }, value);
    if (optionValue === null) throw new Error(`Opcao "${value}" nao encontrada no SimplesVet`);
    await locator.selectOption(optionValue);
    return;
  }
  await locator.fill(value);
  await locator.press('Enter').catch(() => undefined);
}

async function login(page) {
  const userSelector = env('SIMPLESVET_USERNAME_SELECTOR', 'input[name="usuario"], input[name="username"], input[type="email"]');
  const passwordSelector = env('SIMPLESVET_PASSWORD_SELECTOR', 'input[name="senha"], input[name="password"], input[type="password"]');
  let opened = false;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await page.goto(required('SIMPLESVET_LOGIN_URL'), { waitUntil: 'commit', timeout: 90000 });
      if (!page.url().includes('/login/')) {
        opened = true;
        break;
      }
      await page.locator(userSelector).first().waitFor({ state: 'visible', timeout: 45000 });
      opened = true;
      break;
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await page.goto('about:blank', { waitUntil: 'commit', timeout: 10000 }).catch(() => undefined);
        await page.waitForTimeout(2500 * attempt);
      }
    }
  }
  if (!opened) throw lastError || new Error('Pagina de login do SimplesVet indisponivel');
  if (!page.url().includes('/login/')) {
    await selectUnit(page);
    return;
  }
  const username = clean(salesAccount?.username);
  if (!username) throw new Error('SIMPLESVET_SALES_USER nao configurada');
  await page.locator(userSelector).first().fill(username);
  const password = String(salesAccount?.password ?? '');
  if (!password) throw new Error('SIMPLESVET_SALES_PASSWORD nao configurada');
  await page.locator(passwordSelector).first().fill(password);
  const submitSelector = env('SIMPLESVET_SUBMIT_SELECTOR');
  if (submitSelector) await page.locator(submitSelector).first().click();
  else await page.getByRole('button', { name: /entrar|acessar|login/i }).first().click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login/'), {
    waitUntil: 'domcontentloaded', timeout: 60000,
  });
  await selectUnit(page);
}

async function selectUnit(page) {
  const unitName = clean(salesAccount?.unit_name);
  if (!unitName) return;
  const configured = env('SIMPLESVET_SALES_UNIT_SELECTOR');
  if (configured) {
    const field = page.locator(configured).first();
    await field.waitFor({ state: 'visible', timeout: 15000 });
    const tag = await field.evaluate((element) => element.tagName.toLowerCase());
    if (tag === 'select') await field.selectOption({ label: unitName });
    else if (!(await field.innerText()).includes(unitName)) throw new Error(`Unidade nao confere: ${unitName}`);
    else await field.click();
    await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    return;
  }
  const option = page.locator('select').filter({ has: page.locator(`option`, { hasText: unitName }) }).first();
  if (await option.count()) {
    await option.selectOption({ label: unitName });
    await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    return;
  }
  const text = page.getByText(unitName, { exact: true }).first();
  if (await text.count()) {
    await text.click();
    await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    return;
  }
  // Contas com uma unica unidade entram diretamente no dashboard.
  if (!page.url().includes('/login/')) return;
  throw new Error(`Unidade nao encontrada: ${unitName}`);
}

async function getVindiCustomer(customerId) {
  if (!customerId) throw new Error('Fatura paga sem customer_id');
  const base = required('VINDI_API_BASE').replace(/\/$/, '');
  const key = required('VINDI_API_KEY');
  const response = await fetch(`${base}/customers/${customerId}`, {
    headers: {
      Accept: 'application/json',
      Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`,
    },
    signal: AbortSignal.timeout(40000),
  });
  if (!response.ok) throw new Error(`Vindi customer HTTP ${response.status}`);
  const json = await response.json();
  return json.customer ?? json;
}

function customerCpf(customer) {
  const values = [customer?.registry_code, customer?.cpf, customer?.document,
    customer?.document_number, customer?.metadata?.cpf, customer?.metadata?.document];
  return values.map(digits).find((value) => value.length === 11) || '';
}

function billFromJob(job) {
  return job?.source?.event?.data?.bill ?? {};
}

function itemMappingKey(item) {
  const productId = Number(item?.product?.id ?? item?.product_id ?? 0);
  const code = clean(item?.product?.code);
  const name = clean(item?.product?.name || item?.description || code);
  const identity = productId > 0 ? `id:${productId}` : (code ? `code:${normalizedName(code)}` : `name:${normalizedName(name)}`);
  return createHash('sha256').update(identity).digest('hex');
}

function billItems(bill, mappings) {
  const items = Array.isArray(bill?.bill_items) ? bill.bill_items : [];
  return items.map((item) => {
    const mapping = mappings?.[itemMappingKey(item)] ?? null;
    if (!mapping || mapping.mapping_status === 'pending') {
      throw new Error(`Produto Vindi sem conciliacao: ${clean(item?.product?.name || item?.description || 'sem nome')}`);
    }
    if (mapping.mapping_status === 'ignored') return null;
    const quantity = Math.max(1, Number(item?.quantity ?? 1) || 1);
    const total = Number(item?.amount ?? item?.pricing_schema?.price ?? 0) || 0;
    const name = clean(mapping.simplesvet_product_name || item?.product?.name || item?.description);
    return {
      key: clean(mapping.simplesvet_product_code || mapping.simplesvet_product_name),
      name,
      quantity,
      unitPrice: Number(total / quantity) || 0,
    };
  }).filter(Boolean);
}

async function locateCustomer(page, cpf, customerName) {
  const input = page.locator(required('SIMPLESVET_SALE_CUSTOMER_SELECTOR')).first();
  await input.waitFor({ state: 'visible', timeout: 20000 });
  const search = page.locator(required('SIMPLESVET_SALE_CUSTOMER_SEARCH_SELECTOR')).first();
  // Os resultados abrem no segundo painel da gaveta (#cliente), fora de #pesquisa.
  // data-tipo="C" e o responsavel; o nome do animal usa a mesma classe com data-tipo="A".
  const customerLinks = page.locator(`${required('SIMPLESVET_SALE_CUSTOMER_RESULTS_SELECTOR')}:visible`);
  const notFound = page.getByText('Nenhum cliente foi encontrado');

  const find = async (term, type) => {
    // O valor do campo principal e copiado para "Responsavel" na gaveta, e a busca
    // combina os campos (E): CPF com Responsavel preenchido nunca encontra ninguem.
    await input.fill('');
    const drawer = page.locator('#pesquisa');
    if (!(await drawer.isVisible().catch(() => false))) {
      await page.locator('.blockUI.blockOverlay').waitFor({ state: 'hidden', timeout: 15000 }).catch(() => undefined);
      await search.click();
    }
    await drawer.waitFor({ state: 'visible', timeout: 15000 });
    const nameInput = page.locator(env('SIMPLESVET_SALE_CUSTOMER_NAME_SELECTOR', '#pesquisa input#nome:visible')).last();
    const cpfInput = page.locator(env('SIMPLESVET_SALE_CUSTOMER_CPF_SELECTOR', '#pesquisa input#cpf:visible')).last();
    await cpfInput.waitFor({ state: 'visible', timeout: 15000 });
    await nameInput.fill(type === 'name' ? term : '');
    await cpfInput.fill(type === 'cpf' ? term : '');
    // Se o Enter chega antes do JS do SimplesVet, o navegador envia o <form action="action">
    // e cai no 404 /pontodevenda/action. Bloqueia so o envio nativo; o AJAX deles continua.
    await page.evaluate(() => {
      for (const form of document.querySelectorAll('#pesquisa form')) {
        if (form.dataset.botGuard) continue;
        form.addEventListener('submit', (event) => event.preventDefault(), true);
        form.dataset.botGuard = '1';
      }
    });
    const field = type === 'cpf' ? cpfInput : nameInput;
    for (let attempt = 1; attempt <= 5; attempt++) {
      await field.press('Enter');
      const answered = await Promise.any([
        customerLinks.first().waitFor({ state: 'visible', timeout: 8000 }),
        notFound.first().waitFor({ state: 'visible', timeout: 8000 }),
      ]).then(() => true, () => false);
      if (answered) break;
    }
    if (type === 'cpf') return { count: await customerLinks.count(), link: customerLinks.first() };
    // Por nome, so vale o responsavel com nome identico (a busca do SimplesVet e por trecho).
    const texts = await customerLinks.allInnerTexts();
    const matches = texts.flatMap((text, index) => (normalizedName(text) === normalizedName(term) ? [index] : []));
    return { count: matches.length, link: customerLinks.nth(matches[0] ?? 0) };
  };

  let found = await find(cpf, 'cpf');
  if (found.count === 0 && customerName) {
    // Recomeca com o PDV limpo em vez de navegar entre os paineis da gaveta.
    await page.goto(required('SIMPLESVET_SALES_URL'), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await input.waitFor({ state: 'visible', timeout: 20000 });
    found = await find(customerName, 'name');
  }
  if (found.count !== 1) throw new Error(`Cliente retornou ${found.count} resultados no SimplesVet; revisao manual necessaria`);
  await found.link.click();
  await page.waitForFunction(() => Boolean(document.querySelector('input[name="pes_int_codigo"]')?.value), null, { timeout: 15000 })
    .catch(() => { throw new Error('Cliente clicado, mas o PDV nao registrou o codigo do cliente'); });
}

async function addItem(page, item) {
  const productInput = page.locator(required('SIMPLESVET_SALE_PRODUCT_SELECTOR')).first();
  await productInput.waitFor({ state: 'visible', timeout: 15000 });
  const quantitySelector = env('SIMPLESVET_SALE_QUANTITY_SELECTOR');
  if (quantitySelector) await page.locator(quantitySelector).first().fill(String(item.quantity));
  const rowsSelector = required('SIMPLESVET_SALE_PRODUCT_RESULTS_SELECTOR');
  // O SimplesVet nao acrescenta o item no fim: ao reagrupar por animal ele pode ir para o topo.
  // Cada linha tem um data-uid proprio, entao o item novo e o uid que nao existia antes.
  const before = await page.locator(rowsSelector).evaluateAll((rows) => rows.map((row) => row.dataset.uid));
  await productInput.fill(item.key);
  await productInput.press('Enter');
  const uid = await page.waitForFunction(
    ({ selector, previous, key }) => Array.from(document.querySelectorAll(selector))
      .find((row) => row.dataset.uid && !previous.includes(row.dataset.uid) && row.textContent.includes(key))
      ?.dataset.uid,
    { selector: rowsSelector, previous: before, key: item.key },
    { timeout: 20000 },
  ).then((handle) => handle.jsonValue());
  if (item.unitPrice > 0) await setItemPrice(page, page.locator(`${rowsSelector}[data-uid="${uid}"]`), item);
  const addSelector = env('SIMPLESVET_SALE_ADD_ITEM_SELECTOR');
  if (addSelector) await page.locator(addSelector).last().click();
}

// O item entra com o preco de tabela do SimplesVet; a venda precisa do valor cobrado na Vindi.
// O preco so muda pelo modal "Alterar item da venda", aberto ao clicar no item.
async function setItemPrice(page, row, item) {
  const current = Number(await row.getAttribute('data-vpr_dec_preco'));
  if (Math.abs(current - item.unitPrice) < 0.005) return;
  const brl = (value) => value.toFixed(2).replace('.', ',');
  const modal = page.locator(env('SIMPLESVET_SALE_ITEM_MODAL_SELECTOR', '#edicao-box'));
  await row.locator('td').first().click();
  await modal.waitFor({ state: 'visible', timeout: 15000 });
  const price = modal.locator(env('SIMPLESVET_SALE_PRICE_SELECTOR', '#e__vpr_dec_preco'));
  if (await price.isEnabled()) {
    await price.fill(brl(item.unitPrice));
    await price.press('Tab');
  } else {
    // Produto sem "preco variavel" no cadastro do SimplesVet: o campo Preco vem bloqueado.
    // Valor da Vindi menor que o da tabela entra como desconto no item; maior nao tem como lancar.
    if (item.unitPrice > current) {
      await modal.locator('button.close').click().catch(() => undefined);
      throw new Error(`Preco bloqueado: ${item.name} nao tem preco variavel no SimplesVet (tabela R$ ${current.toFixed(2)}; Vindi R$ ${item.unitPrice.toFixed(2)})`);
    }
    await modal.locator('#btn_v_e__vpr_cha_tipodesconto').click();
    const discount = modal.locator(env('SIMPLESVET_SALE_ITEM_DISCOUNT_SELECTOR', '#e__vpr_dec_desconto'));
    await discount.fill(brl((current - item.unitPrice) * item.quantity));
    await discount.press('Tab');
  }
  await modal.locator(env('SIMPLESVET_SALE_ITEM_SAVE_SELECTOR', '#btn_alterarproduto')).click();
  await modal.waitFor({ state: 'hidden', timeout: 15000 });
  const net = Number(await row.getAttribute('data-vpr_dec_liquido'));
  const expected = item.unitPrice * item.quantity;
  if (Math.abs(net - expected) >= 0.005) {
    throw new Error(`Preco do item nao mudou: esperado R$ ${expected.toFixed(2)}; ficou R$ ${Number.isFinite(net) ? net.toFixed(2) : 'invalido'}`);
  }
}

// Etapa atual da venda: decide se vale repetir com novo login (so falhas antes de mexer na venda).
let currentStage = '';
function stage(job, name, extra = '') {
  currentStage = name;
  console.log(`VENDA_SV_ETAPA bill_id=${job.bill_id} etapa=${name}${extra ? ` ${extra}` : ''}`);
}

async function createAndReceiveSale(page, job) {
  const bill = billFromJob(job);
  const customer = await getVindiCustomer(Number(job.customer_id || bill?.customer?.id || 0));
  const cpf = customerCpf(customer);
  if (!cpf) throw new Error('CPF ausente ou invalido na Vindi');
  const items = billItems(bill, job.product_mappings);
  if (!items.length) throw new Error('Fatura Vindi sem produtos habilitados na conciliacao');

  stage(job, 'abrir_pdv');
  await page.goto(required('SIMPLESVET_SALES_URL'), { waitUntil: 'domcontentloaded', timeout: 60000 });
  stage(job, 'localizar_cliente');
  await locateCustomer(page, cpf, clean(customer?.name || job.customer_name));
  stage(job, 'cliente_ok');
  for (const item of items) {
    stage(job, 'adicionar_produto', `codigo=${item.key}`);
    await addItem(page, item);
  }
  stage(job, 'produtos_ok');

  const referenceSelector = required('SIMPLESVET_SALE_REFERENCE_SELECTOR');
  await page.locator(referenceSelector).first().fill(`VINDI #${job.bill_id}`);

  const expectedTotal = items.reduce((total, item) => total + (item.unitPrice * item.quantity), 0);
  const totalField = page.locator(required('SIMPLESVET_SALE_TOTAL_SELECTOR')).first();
  await totalField.waitFor({ state: 'visible', timeout: 15000 });
  const displayedTotal = moneyNumber(await totalField.textContent());
  if (!Number.isFinite(displayedTotal) || Math.abs(displayedTotal - expectedTotal) > 0.01) {
    throw new Error(`Total divergente: Vindi R$ ${expectedTotal.toFixed(2)}; SimplesVet R$ ${Number.isFinite(displayedTotal) ? displayedTotal.toFixed(2) : 'invalido'}`);
  }

  let saleCreated = false;
  let saleId = '';
  try {
    stage(job, 'criar_venda');
    await page.locator(required('SIMPLESVET_SALE_SAVE_RECEIVE_SELECTOR')).first().click();
    saleCreated = true;
    let payment = await waitReceiptModal(page, job);
    saleId = await readSaleCode(page);
    if (!saleId) throw new Error('SimplesVet criou a venda sem informar o codigo');
    await queueRequest({
      action: 'checkpoint', id: job.id, lease_token: job.lease_token,
      simplesvet_sale_id: saleId, result: { stage: 'sale_created', reference: `VINDI #${job.bill_id}` },
    });
    stage(job, 'venda_criada', `sale_id=${saleId}`);
    // Depois de salvar, repetir do zero criaria outra venda para a mesma fatura: as novas
    // tentativas reabrem esta venda e refazem so o recebimento.
    let lastError;
    for (let attempt = 1; attempt <= receiptAttempts; attempt++) {
      try {
        if (attempt > 1) {
          stage(job, 'reabrir_venda', `sale_id=${saleId} tentativa=${attempt}`);
          const already = await reopenSaleForReceipt(page, job, saleId);
          if (already) return { saleId, items, confirmation: already };
          payment = await waitReceiptModal(page, job);
        }
        const status = await confirmReceipt(page, job, payment, expectedTotal);
        return { saleId, items, confirmation: status };
      } catch (error) {
        lastError = error;
        await page.screenshot({ path: path.join(root, 'logs', `simplesvet-sales-error-${job.bill_id}-baixa-${attempt}.png`), fullPage: true }).catch(() => undefined);
        if (error?.manualReview === true) throw error;
        if (attempt < receiptAttempts) console.warn(`VENDA_SV_REPETIR_BAIXA bill_id=${job.bill_id} sale_id=${saleId} tentativa=${attempt} motivo=${clean(error?.message || error)}`);
      }
    }
    throw lastError;
  } catch (error) {
    if (saleCreated) {
      error.manualReview = true;
      error.saleId = saleId;
    }
    throw error;
  }
}

// O status da venda e um selo (span.badge) no resumo: "Em atendimento" antes da baixa.
function waitBaixado(page, timeout) {
  return page.waitForFunction(() => [...document.querySelectorAll('span.badge')]
    .find((badge) => badge.getBoundingClientRect().width > 0 && badge.textContent.trim() === 'Baixado')
    ?.textContent.trim(), null, { timeout }).then((handle) => handle.jsonValue(), () => '');
}

// O codigo da venda (o mesmo de "Consulta vendas") aparece na linha "Codigo" do resumo.
// #ven_int_codigo guarda outro id, interno, e so nos formularios dos modais.
function readSaleCode(page, timeout = 15000) {
  return page.waitForFunction(() => {
    for (const row of document.querySelectorAll('tr')) {
      if (row.getBoundingClientRect().width === 0 || row.cells.length < 2) continue;
      if (!/^C[oó]digo:?$/i.test(row.cells[0].textContent.trim())) continue;
      const code = row.cells[1].textContent.trim();
      if (/^\d+$/.test(code)) return code;
    }
    return '';
  }, null, { timeout }).then(async (handle) => clean(await handle.jsonValue()), () => '');
}

// Espera o modal de recebimento. Se o cliente tem outras vendas em aberto, o SimplesVet pergunta
// antes o que baixar ("Atencao"); a fatura da Vindi corresponde so a esta venda.
async function waitReceiptModal(page, job) {
  const payment = page.locator(required('SIMPLESVET_SALE_PAYMENT_SELECTOR')).first();
  const onlyThisSale = page.locator('button:visible, a:visible')
    .filter({ hasText: /^\s*Baixar apenas esta venda\s*$/ }).first();
  const opened = await Promise.any([
    payment.waitFor({ state: 'visible', timeout: 20000 }).then(() => 'recebimento'),
    onlyThisSale.waitFor({ state: 'visible', timeout: 20000 }).then(() => 'atencao'),
  ]).catch(() => { throw new Error('O recebimento nao abriu'); });
  if (opened === 'atencao') {
    stage(job, 'baixar_apenas_esta_venda');
    await onlyThisSale.click();
    await payment.waitFor({ state: 'visible', timeout: 20000 });
  }
  return payment;
}

async function confirmReceipt(page, job, payment, amount) {
  const creditCoversReceipt = async () => {
    const receiptText = clean(await page.locator('body').innerText().catch(() => ''));
    return /cr[eé]dito (?:foi )?suficiente para quitar|restar[aá] um cr[eé]dito/i.test(receiptText);
  };
  const throwCreditReview = () => {
    const error = new Error('Cliente possui credito no SimplesVet; concluir a baixa em revisao manual');
    error.manualReview = true;
    throw error;
  };
  if (await creditCoversReceipt()) throwCreditReview();
  const cashierSelector = env('SIMPLESVET_SALE_CASHIER_SELECTOR');
  if (cashierSelector) {
    const cashier = page.locator(cashierSelector).first();
    const configuredCashier = env('SIMPLESVET_SALE_CASHIER_VALUE');
    if (configuredCashier) {
      await selectConfigured(cashier, configuredCashier);
    } else {
      const available = await cashier.locator('option:not([disabled])').evaluateAll((options) => options
        .map((option) => ({ value: option.value, text: option.textContent.trim() }))
        .filter((option) => option.value && !/selecione/i.test(option.text)));
      if (!available.length) throw new Error('Nenhum caixa aberto no SimplesVet');
      await cashier.selectOption(available[0].value);
    }
  }
  try {
    await selectConfigured(payment, env('SIMPLESVET_SALE_PAYMENT_VALUE', 'Vindi'));
  } catch (error) {
    // Ao escolher a forma, o SimplesVet pode aplicar automaticamente um credito
    // existente e esconder o select. Essa decisao deve ficar com o operador.
    if (await creditCoversReceipt()) throwCreditReview();
    throw error;
  }
  const amountSelector = env('SIMPLESVET_SALE_RECEIVED_AMOUNT_SELECTOR');
  if (amountSelector && amount > 0) {
    await page.locator(amountSelector).first().fill(amount.toFixed(2).replace('.', ','));
  }
  // Se o cliente tem credito no SimplesVet, o valor da Vindi passa do "Total a receber" e o
  // SimplesVet pede confirmacao do credito do troco. Sem resposta, o Playwright cancela o
  // confirm() e nada e registrado; aqui a confirmacao e aceita e registrada no log.
  const dialogs = [];
  const acceptDialog = async (dialog) => { dialogs.push(clean(dialog.message())); await dialog.accept(); };
  page.on('dialog', acceptDialog);
  let status = '';
  try {
    const confirm = page.locator(required('SIMPLESVET_SALE_CONFIRM_SELECTOR')).first();
    await confirm.click();
    stage(job, 'confirmar_baixa');
    status = await waitBaixado(page, 15000);
    if (!status) {
      // Confirmacao em modal da pagina (bootbox) em vez de confirm() do navegador.
      const bootbox = page.locator('.bootbox:visible').last();
      if (await bootbox.count()) {
        dialogs.push(clean(await bootbox.innerText()));
        await bootbox.locator('.btn-primary, button[data-bb-handler="confirm"], button[data-bb-handler="ok"]').first().click();
      } else if (await confirm.isVisible()) {
        // O modal de recebimento continua aberto: o primeiro clique nao foi aceito.
        stage(job, 'confirmar_baixa_novamente');
        await confirm.click();
      }
      status = await waitBaixado(page, 30000);
    }
  } finally {
    page.off('dialog', acceptDialog);
  }
  if (dialogs.length) console.log(`VENDA_SV_CONFIRMACAO bill_id=${job.bill_id} ${dialogs.join(' | ')}`);
  if (!status) throw new Error('Recebimento confirmado, mas a venda nao ficou "Baixado"');
  return status;
}

// Reabre pelo codigo uma venda que o bot ja criou, para refazer so o recebimento.
// Retorna "Baixado" se ela ja estiver baixada (o recebimento anterior tinha entrado).
async function reopenSaleForReceipt(page, job, saleId) {
  await page.goto(required('SIMPLESVET_SALES_URL'), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator(required('SIMPLESVET_SALE_CUSTOMER_SELECTOR')).first().waitFor({ state: 'visible', timeout: 20000 });

  // Atalho: vendas recentes normalmente ainda aparecem na lista lateral.
  let entry = page.getByText(saleId, { exact: true }).first();
  let found = await entry.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
  if (!found) {
    await page.getByText('Pago', { exact: true }).last().click().catch(() => undefined);
    entry = page.getByText(saleId, { exact: true }).first();
    found = await entry.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
  }

  // Vendas antigas saem da lista lateral. Nesse caso usa Localizar venda e pesquisa o codigo.
  if (!found) {
    const buttons = [
      page.getByRole('button', { name: /localizar venda/i }),
      page.getByRole('link', { name: /localizar venda/i }),
      page.getByText(/localizar venda/i, { exact: true }),
    ];
    let lookup = null;
    for (const candidate of buttons) {
      if (await candidate.first().isVisible().catch(() => false)) { lookup = candidate.first(); break; }
    }
    if (!lookup) throw new Error('Botao Localizar venda nao encontrado no PDV');
    await lookup.click();
    const drawer = page.locator('#pesquisa').last();
    await drawer.waitFor({ state: 'visible', timeout: 15000 });
    const codeFields = [
      drawer.getByLabel(/c[oó]digo.*venda|venda.*c[oó]digo/i),
      drawer.locator('input#codigo, input[name="codigo"], input[name="cod_venda"], input[name="venda"]'),
      drawer.locator('input:visible').first(),
    ];
    let codeField = null;
    for (const candidate of codeFields) {
      if (await candidate.first().isVisible().catch(() => false)) { codeField = candidate.first(); break; }
    }
    if (!codeField) throw new Error('Campo Codigo da venda nao encontrado');
    await codeField.fill(saleId);
    const submit = drawer.getByRole('button', { name: /pesquisar/i }).first();
    await submit.click();
    const pattern = new RegExp(`(^|\\D)${saleId}(\\D|$)`);
    const candidates = [
      drawer.locator('a.item_pesquisa:visible').filter({ hasText: pattern }),
      drawer.locator('table tbody tr:visible').filter({ hasText: pattern }),
      drawer.getByText(saleId, { exact: true }),
      drawer.getByText(pattern),
      page.getByText(saleId, { exact: true }),
      page.getByText(pattern),
    ];
    const deadline = Date.now() + 20000;
    let result = null;
    while (!result && Date.now() < deadline) {
      for (const candidate of candidates) {
        if (await candidate.first().isVisible().catch(() => false)) { result = candidate.first(); break; }
      }
      if (!result) await page.waitForTimeout(250);
    }
    if (!result) throw new Error(`Venda ${saleId} nao encontrada no SimplesVet`);
    const link = result.locator('a:visible').first();
    await (await link.count() ? link : result).click();
    await drawer.waitFor({ state: 'hidden', timeout: 15000 });
  } else {
    await entry.click();
  }

  const code = await readSaleCode(page);
  if (code !== saleId) throw new Error(`A venda ${saleId} nao abriu para refazer o recebimento (abriu ${code || 'nada'})`);
  if (!(await page.locator('body').innerText()).includes(`VINDI #${job.bill_id}`)) {
    throw new Error(`A venda ${saleId} nao tem a observacao VINDI #${job.bill_id}`);
  }
  const already = await waitBaixado(page, 2000);
  if (already) return already;
  await page.locator(env('SIMPLESVET_SALE_RECEIVE_OPEN_SELECTOR', '#v__btn_baixar_view')).first().click();
  return '';
}

// Retoma em outra execucao uma venda cujo codigo ja foi salvo no checkpoint.
// Nunca remonta cliente ou produtos, portanto nao cria outra venda.
async function resumeExistingReceipt(page, job) {
  const saleId = clean(job.simplesvet_sale_id);
  if (!saleId) throw new Error('Codigo da venda ausente para retomar a baixa');
  const items = billItems(billFromJob(job), job.product_mappings);
  const expectedTotal = items.reduce((total, item) => total + (item.unitPrice * item.quantity), 0);
  let lastError;
  for (let attempt = 1; attempt <= receiptAttempts; attempt++) {
    try {
      stage(job, 'reabrir_venda_pendente', `sale_id=${saleId} tentativa=${attempt}`);
      const already = await reopenSaleForReceipt(page, job, saleId);
      if (already) return { saleId, items, confirmation: already, resumed: true, alreadyPaid: true };
      const payment = await waitReceiptModal(page, job);
      const status = await confirmReceipt(page, job, payment, expectedTotal);
      return { saleId, items, confirmation: status, resumed: true };
    } catch (error) {
      lastError = error;
      await page.screenshot({ path: path.join(root, 'logs', `simplesvet-sales-error-${job.bill_id}-retomada-${attempt}.png`), fullPage: true }).catch(() => undefined);
      if (error?.manualReview === true) throw error;
      if (attempt < receiptAttempts) console.warn(`VENDA_SV_REPETIR_BAIXA_PENDENTE bill_id=${job.bill_id} sale_id=${saleId} tentativa=${attempt} motivo=${clean(error?.message || error)}`);
    }
  }
  if (lastError && lastError.manualReview !== true) lastError.manualReview = false;
  throw lastError || new Error(`Nao foi possivel retomar a baixa da venda ${saleId}`);
}

let browser;
let page;
let exitCode = 0;
let processed = 0;
async function openSalesSession() {
  if (page) await page.context().close().catch(() => undefined);
  page = null;
  // Sinais ficam com o worker (stopRequested), para nao fechar o navegador no meio de uma venda.
  if (!browser) {
    browser = await chromium.launch({
      headless: env('SIMPLESVET_HEADLESS', '1') !== '0', handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false,
    });
  }
  const context = await browser.newContext({ locale: 'pt-BR' });
  page = await context.newPage();
  await login(page);
}

try {
  const remoteConfig = await queueRequest({ action: 'config' });
  if (!remoteConfig.configured || !remoteConfig.settings) {
    throw new Error('Conta exclusiva do SimplesVet nao configurada no painel Lis-onTech');
  }
  salesAccount = remoteConfig.settings;
  const retries = loadRetries();
  for (const [billId, entry] of Object.entries(retries)) {
    if (entry.cycles >= autoRetryCycles || Date.now() - entry.failedAt < autoRetryMs) continue;
    const answer = await queueRequest({ action: 'retry_now', bill_id: Number(billId), confirm_no_sale: true })
      .catch((error) => ({ released: 0, error: clean(error?.message || error) }));
    entry.cycles += 1;
    // Nada liberado: a fatura ja foi concluida, esta pendente ou tem venda vinculada. Para de tentar.
    if (!answer.released) entry.cycles = autoRetryCycles;
    console.log(`VENDA_SV_RETENTATIVA bill_id=${billId} rodada=${entry.cycles}/${autoRetryCycles} liberada=${answer.released ?? 0}${answer.error ? ` erro=${answer.error}` : ''}`);
  }
  saveRetries(retries);
  const seen = new Set();
  for (let index = 0; index < batchSize; index++) {
    if (index > 0 && pauseMs) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    // A execucao nao tem limite: desligar no config.env ou um kill encerram entre uma venda e outra.
    if (stopRequested || !salesStillEnabled()) {
      console.log(`VENDAS_SV encerrando: ${stopRequested ? 'sinal recebido' : 'SIMPLESVET_SALES_ENABLED desligado'}`);
      break;
    }
    // Reserva apenas uma tarefa. As demais continuam na fila ate a venda atual terminar.
    const claimed = await queueRequest({ action: 'claim', limit: 1 });
    const job = Array.isArray(claimed.jobs) ? claimed.jobs[0] : null;
    if (!job) break;
    if (seen.has(job.id)) {
      // A fila devolveu uma fatura que ja falhou nesta execucao: fica para o proximo ciclo.
      await queueRequest({
        action: 'fail', id: job.id, lease_token: job.lease_token,
        error: 'Devolvida pela fila na mesma execucao; nova tentativa no proximo ciclo', manual_review: false,
      }).catch((queueError) => console.error(`VENDA_SV_ACK_ERRO ${clean(queueError?.message || queueError)}`));
      console.log(`VENDA_SV_PAUSA bill_id=${job.bill_id} repetida nesta execucao; encerrando o ciclo`);
      break;
    }
    seen.add(job.id);
    processed++;

    try {
      let result;
      let lastError;
      for (let runAttempt = 1; runAttempt <= sessionAttempts; runAttempt++) {
        try {
          currentStage = '';
          if (!page) await openSalesSession();
          result = clean(job.simplesvet_sale_id)
            ? await resumeExistingReceipt(page, job)
            : await createAndReceiveSale(page, job);
          break;
        } catch (error) {
          lastError = error;
          if (page) {
            const screenshot = path.join(root, 'logs', `simplesvet-sales-error-${job.bill_id}-tentativa-${runAttempt}.png`);
            await page.screenshot({ path: screenshot, fullPage: true }).catch(() => undefined);
          }
          // Venda ja salva nao se repete do zero (criaria outra): o recebimento ja foi repetido la dentro.
          if (error?.manualReview === true || runAttempt === sessionAttempts) throw error;
          console.warn(`VENDA_SV_REPETIR bill_id=${job.bill_id} tentativa=${runAttempt} motivo=${clean(error?.message || error)}`);
          // Falha no login ou pagina fechada pede nova sessao; nos demais casos a proxima tentativa
          // so reabre o PDV com o mesmo login.
          if (!page || page.isClosed() || currentStage === '') await openSalesSession();
          await page.waitForTimeout(2000 * runAttempt);
        }
      }
      if (!result) throw lastError || new Error('Venda nao processada');
      await queueRequest({
        action: 'complete', id: job.id, lease_token: job.lease_token,
        simplesvet_sale_id: result.saleId, result,
      });
      console.log(`VENDA_SV_OK bill_id=${job.bill_id} sale_id=${result.saleId || '-'}`);
      if (retries[job.bill_id]) {
        delete retries[job.bill_id];
        saveRetries(retries);
      }
    } catch (error) {
      exitCode = 1;
      const message = clean(error?.message || error).slice(0, 8000);
      if (env('SIMPLESVET_SALES_DEBUG_DOM') === '1' && page) {
        const drawerHtml = await page.locator('#pesquisa').evaluate((element) => element.outerHTML).catch(() => '');
        const fs = await import('node:fs/promises');
        await fs.writeFile(path.join(root, 'logs', `simplesvet-sales-drawer-${job.bill_id}.html`), drawerHtml).catch(() => undefined);
      }
      await queueRequest({
        action: 'fail', id: job.id, lease_token: job.lease_token,
        error: message, manual_review: error?.manualReview === true,
      }).catch((queueError) => console.error(`VENDA_SV_ACK_ERRO ${clean(queueError?.message || queueError)}`));
      console.error(`VENDA_SV_ERRO bill_id=${job.bill_id} ${message}`);
      if (error?.manualReview === true) {
        // Venda criada: nunca volta sozinha, para nao duplicar.
        delete retries[job.bill_id];
      } else {
        const previous = retries[job.bill_id];
        retries[job.bill_id] = { cycles: previous?.cycles ?? 0, failedAt: Date.now(), error: message.slice(0, 300) };
        if (retries[job.bill_id].cycles < autoRetryCycles) {
          console.log(`VENDA_SV_RETENTATIVA_AGENDADA bill_id=${job.bill_id} em ${autoRetryMs / 60000} min`);
        }
      }
      saveRetries(retries);
      if (page) {
        await page.context().close().catch(() => undefined);
        page = null;
      }
    }
  }
  if (processed === 0) console.log('VENDAS_SV fila vazia');
} finally {
  if (browser) await browser.close();
}
process.exitCode = exitCode;
