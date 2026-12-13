import { createLogger } from '../lib/logger.js';
import { runOutboxRelay } from './outbox-relay.js';
import { runPaymentWorker } from './payment-worker.js';
import { runRecon } from './recon.js';

const log = createLogger('worker');
const controller = new AbortController();

// Graceful shutdown: Kubernetes sends SIGTERM before killing a pod.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    log.info({ sig }, 'shutting down after current batch');
    controller.abort();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

await Promise.all([
  runPaymentWorker(controller.signal),
  runRecon(controller.signal),
  runOutboxRelay(controller.signal),
]);
process.exit(0);
