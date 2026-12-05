import fs from 'node:fs';

const file = '/opt/lisontech-simplesvet/rpa/simplesvet-sales-worker.js';
let source = fs.readFileSync(file, 'utf8');
const start = source.indexOf('async function reopenSaleForReceipt(page, job, saleId) {');
const resumeComment = source.indexOf('// Retoma em outra execucao', start);
const end = resumeComment < 0 ? -1 : source.lastIndexOf('}', resumeComment);
if (start < 0 || end < 0) throw new Error('Funcao reopenSaleForReceipt nao encontrada');

const replacement = `async function reopenSaleForReceipt(page, job, saleId) {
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
    const pattern = new RegExp(\`(^|\\\\D)\${saleId}(\\\\D|$)\`);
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
    if (!result) throw new Error(\`Venda \${saleId} nao encontrada no SimplesVet\`);
    const link = result.locator('a:visible').first();
    await (await link.count() ? link : result).click();
    await drawer.waitFor({ state: 'hidden', timeout: 15000 });
  } else {
    await entry.click();
  }

  const code = await readSaleCode(page);
  if (code !== saleId) throw new Error(\`A venda \${saleId} nao abriu para refazer o recebimento (abriu \${code || 'nada'})\`);
  if (!(await page.locator('body').innerText()).includes(\`VINDI #\${job.bill_id}\`)) {
    throw new Error(\`A venda \${saleId} nao tem a observacao VINDI #\${job.bill_id}\`);
  }
  const already = await waitBaixado(page, 2000);
  if (already) return already;
  await page.locator(env('SIMPLESVET_SALE_RECEIVE_OPEN_SELECTOR', '#v__btn_baixar_view')).first().click();
  return '';
}`;

source = source.slice(0, start) + replacement + '\n\n' + source.slice(resumeComment);
fs.writeFileSync(file, source);
console.log('WORKER_SALE_LOOKUP_PATCHED');
