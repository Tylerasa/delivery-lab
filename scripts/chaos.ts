// Control the fakes from your terminal.
//   npm run chaos -- provider '{"dropRate":0.2,"duplicateRate":0.1,"retries":0}'
//   npm run chaos -- maps '{"extraLatencyMs":3500,"rps":20}'
//   npm run chaos -- stats
//   npm run chaos -- reset
import { config } from '../src/lib/config.js';

const [target, json] = process.argv.slice(2);
const urls = { provider: config.providerUrl, maps: config.mapsUrl };
const calm = {
  provider: { dropRate: 0, duplicateRate: 0, minDelayMs: 50, maxDelayMs: 500, retries: 3 },
  maps: { extraLatencyMs: 0, errorRate: 0, rps: 0 },
};

async function post(url: string, body: unknown) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return res.json();
}

if (target === 'provider' || target === 'maps') {
  console.log(target, await post(`${urls[target]}/admin/chaos`, JSON.parse(json ?? '{}')));
} else if (target === 'reset') {
  console.log('provider', await post(`${urls.provider}/admin/chaos`, calm.provider));
  console.log('maps', await post(`${urls.maps}/admin/chaos`, calm.maps));
} else if (target === 'stats') {
  console.log('provider', await (await fetch(`${urls.provider}/admin/stats`)).json());
  console.log('maps', await (await fetch(`${urls.maps}/admin/stats`)).json());
} else {
  console.log("usage: npm run chaos -- provider|maps '<json>' | stats | reset");
}
