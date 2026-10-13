import dotenv from 'dotenv';
dotenv.config({ path: '/opt/lisontech-simplesvet/secure/config.env' });
const action = process.argv[2] || 'stats';
const body = action === 'retry_now'
  ? { action, bill_id: Number(process.argv[3]), confirm_no_sale: process.argv[4] === 'confirmed' }
  : { action };
const response = await fetch(process.env.SIMPLESVET_SALES_QUEUE_URL, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-API-Key': process.env.API_BEARER_TOKEN },
  body: JSON.stringify(body),
});
console.log(`HTTP=${response.status}`);
console.log(JSON.stringify(await response.json()));
