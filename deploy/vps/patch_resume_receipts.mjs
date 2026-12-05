import fs from 'node:fs';

const file = '/opt/lisontech-simplesvet/rpa/simplesvet-sales-worker.js';
let source = fs.readFileSync(file, 'utf8');

if (!source.includes('async function resumeExistingReceipt(')) {
  const marker = /\r?\nlet browser;\r?\nlet page;/;
  if (!marker.test(source)) throw new Error('Ponto de insercao do worker nao encontrado');
  const addition = `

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
      stage(job, 'reabrir_venda_pendente', \`sale_id=\${saleId} tentativa=\${attempt}\`);
      const already = await reopenSaleForReceipt(page, job, saleId);
      if (already) return { saleId, items, confirmation: already, resumed: true, alreadyPaid: true };
      const payment = await waitReceiptModal(page, job);
      const status = await confirmReceipt(page, job, payment, expectedTotal);
      return { saleId, items, confirmation: status, resumed: true };
    } catch (error) {
      lastError = error;
      await page.screenshot({ path: path.join(root, 'logs', \`simplesvet-sales-error-\${job.bill_id}-retomada-\${attempt}.png\`), fullPage: true }).catch(() => undefined);
      if (attempt < receiptAttempts) console.warn(\`VENDA_SV_REPETIR_BAIXA_PENDENTE bill_id=\${job.bill_id} sale_id=\${saleId} tentativa=\${attempt} motivo=\${clean(error?.message || error)}\`);
    }
  }
  if (lastError) lastError.manualReview = false;
  throw lastError || new Error(\`Nao foi possivel retomar a baixa da venda \${saleId}\`);
}
`;
  source = source.replace(marker, `${addition}\nlet browser;\nlet page;`);
}

const oldCall = '          result = await createAndReceiveSale(page, job);';
const newCall = `          result = clean(job.simplesvet_sale_id)
            ? await resumeExistingReceipt(page, job)
            : await createAndReceiveSale(page, job);`;
if (source.includes(oldCall)) source = source.replace(oldCall, newCall);
else if (!source.includes('await resumeExistingReceipt(page, job)')) throw new Error('Chamada do worker nao encontrada');

fs.writeFileSync(file, source);
console.log('WORKER_RECEIPT_RESUME_PATCHED');
