export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://lab:lab@localhost:5432/lab',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  providerUrl: process.env.PROVIDER_URL ?? 'http://localhost:4000',
  providerSecret: process.env.PROVIDER_SECRET ?? 'whsec_dev_only',
  webhookUrl: process.env.WEBHOOK_URL ?? 'http://localhost:3000/webhooks/payments',
  mapsUrl: process.env.MAPS_URL ?? 'http://localhost:4001',
  apiUrl: process.env.API_URL ?? 'http://localhost:3000',
  gatewayUrl: process.env.GATEWAY_URL ?? 'ws://localhost:8080',
  port: Number(process.env.PORT ?? 3000),
  instanceId: process.env.INSTANCE_ID ?? 'local',
};

/** Lagos, roughly the middle of the mainland. Everything is seeded around here. */
export const LAGOS = { lat: 6.5244, lng: 3.3792 };
