import pino from 'pino';
import { config } from './config.js';

export function createLogger(service: string) {
  return pino({ base: { service, instance: config.instanceId } });
}
