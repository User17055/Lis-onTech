import process from 'node:process';

process.loadEnvFile('/opt/lisontech-simplesvet/secure/config.env');
const url = process.env.SIMPLESVET_SALES_QUEUE_URL;
const token = process.env.API_BEARER_TOKEN;
if (!url || !token) throw new Error('Configuracao da fila ausente');

for (const value of process.argv.slice(2)) {
  const billId = Number(value);
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': token },
    body: JSON.stringify({
      action: process.env.RECEIPT_ACTION || 'retry_receipt',
      bill_id: billId,
      error: process.env.RECEIPT_ERROR || undefined,
    }),
  });
  const result = await response.json().catch(() => ({}));
  console.log(JSON.stringify({ bill_id: billId, http: response.status, ...result }));
}
