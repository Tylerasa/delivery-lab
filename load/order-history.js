// k6 load test for Milestone 6: "my past orders" under load.
// Expects a GET /customers/:id/orders route (you build it, with keyset pagination).
//   docker run --rm -i --network delivery-lab_default -e BASE_URL=http://api:3000 grafana/k6 run - < load/order-history.js
import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';

export const options = {
  vus: 50,
  duration: '30s',
  thresholds: { http_req_duration: ['p(95)<100'] },
};

export default function () {
  const customerId = 1 + Math.floor(Math.random() * 1000);
  const res = http.get(`${BASE_URL}/customers/${customerId}/orders?limit=20`);
  check(res, { 'status 200': (r) => r.status === 200 });
}
