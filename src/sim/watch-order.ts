/**
 * Customer simulator (working): follow one order's rider live.
 *   npm run sim:watch -- <orderId> <customerId>
 *
 * Run it twice in two terminals: nginx will usually put them on different
 * gateway instances, and both should still see every update.
 */
import WebSocket from 'ws';
import { config } from '../lib/config.js';

const orderId = Number(process.argv[2]);
const customerId = Number(process.argv[3] ?? 1);
if (!orderId) {
  console.error('usage: npm run sim:watch -- <orderId> [customerId]');
  process.exit(1);
}

const ws = new WebSocket(`${config.gatewayUrl}/?role=customer&customerId=${customerId}`);
ws.on('open', () => {
  console.log(`tracking order ${orderId}...`);
  ws.send(JSON.stringify({ type: 'track', orderId }));
});
ws.on('message', (raw) => console.log(new Date().toISOString(), raw.toString()));
ws.on('close', (code, reason) => console.log('closed', code, reason.toString()));
