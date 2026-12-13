// k6 load test for Milestone 5: thousands of users opening the same popular menu.
// Run (from the repo folder, with the stack up):
//   docker run --rm -i --network delivery-lab_default -e BASE_URL=http://api:3000 grafana/k6 run - < load/menu-stampede.js
// Watch Postgres while it runs:  SELECT count(*) FROM pg_stat_activity WHERE state = 'active';
import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';

export const options = {
  scenarios: {
    stampede: { executor: 'constant-arrival-rate', rate: 2000, timeUnit: '1s', duration: '30s', preAllocatedVUs: 200, maxVUs: 1000 },
  },
  thresholds: { http_req_duration: ['p(95)<200'] },
};

export default function () {
  const res = http.get(`${BASE_URL}/restaurants/1/menu`); // one hot restaurant
  check(res, { 'status 200': (r) => r.status === 200 });
}
