import { randomInt, randomUUID } from 'node:crypto';

import { scenarioGenerators, table } from './task-scenarios.mjs';

const MAX_OUTPUT_TOKENS = 1000;

const zeros = size => Array(size).fill(0);

function ledger(tableBytes) {
  const netCents = zeros(12), entries = zeros(12), reversals = zeros(12);
  const data = table('entry,department,cents,reversal', id => {
    const department = randomInt(12), cents = randomInt(-90000, 90001);
    const reversal = randomInt(7) === 0 ? 1 : 0;
    netCents[department] += reversal ? -cents : cents;
    entries[department]++;
    reversals[department] += reversal;
    return [id, department, cents, reversal];
  }, tableBytes);
  return {
    ...data, kind: 'ledger-reconciliation', result: { netCents, entries, reversals },
    instruction: 'Reconcile the ledger by department ID 0 through 11. For a reversal, negate the signed cents. Return arrays netCents, entries and reversals. Explain the reconciliation controls and show audit checks for unusual balances.',
  };
}

function dependencies(tableBytes) {
  const finish = [0];
  let terminal = 0;
  const data = table('job,duration,dependencyA,dependencyB,dependencyC', id => {
    const duration = randomInt(1, 240);
    const parents = Array.from({ length: 3 }, () => randomInt(id));
    finish[id] = duration + Math.max(...parents.map(parent => finish[parent]));
    if (finish[id] > finish[terminal]) terminal = id;
    return [id, duration, ...parents];
  }, tableBytes);
  return {
    ...data, kind: 'dependency-critical-path',
    result: { makespan: finish[terminal], terminal },
    instruction: 'Compute earliest finishes for a DAG with unlimited workers. Dependency 0 means no predecessor. Every job starts after the latest of its predecessors finishes. Return makespan and the smallest terminal job ID attaining it. Explain the dependency chain, schedule checks and how duplicate predecessors are handled.',
  };
}

function optimization(tableBytes) {
  const capacity = 280, best = zeros(capacity + 1);
  const data = table('item,cost,value,handlingCost,returnRisk', id => {
    const cost = randomInt(3, 85), value = randomInt(50, 50000);
    const handlingCost = randomInt(1, 20), returnRisk = randomInt(20, 10000);
    const weight = cost + handlingCost, benefit = value - returnRisk;
    for (let available = capacity; available >= weight; available--) {
      best[available] = Math.max(best[available], best[available - weight] + benefit);
    }
    return [id, cost, value, handlingCost, returnRisk];
  }, tableBytes);
  return {
    ...data, kind: 'resource-optimization', result: { capacity, optimalValue: best[capacity] },
    instruction: 'Solve exact 0/1 resource allocation under capacity 280. Each item consumes cost+handlingCost and contributes value-returnRisk. Return capacity and optimalValue. Explain the recurrence, an optimal feasible allocation, its totals, and checks against a greedy baseline.',
  };
}

function incidents(tableBytes) {
  const counts = zeros(12), slowFailures = zeros(12), latencySums = zeros(12);
  const data = table('request,service,latencyMs,status,retries', id => {
    const service = randomInt(12), latencyMs = randomInt(5, 20000);
    const status = randomInt(5) === 0 ? 503 : 200, retries = randomInt(4);
    counts[service]++;
    latencySums[service] += latencyMs;
    if (status === 503 && latencyMs >= 10000 && retries > 0) slowFailures[service]++;
    return [id, service, latencyMs, status, retries];
  }, tableBytes);
  return {
    ...data, kind: 'incident-analysis', result: { counts, slowFailures, latencySums },
    instruction: 'Analyze service telemetry by service ID 0 through 11. Return counts, latencySums, and slowFailures (503 responses with at least 10000ms latency and at least one retry). Identify the biggest problem, test a retry-amplification hypothesis and propose measurable remediation.',
  };
}

function inventory(tableBytes) {
  const stock = Array.from({ length: 10 }, () => randomInt(500, 1000));
  const initial = [...stock], stockouts = zeros(10);
  const data = table('event,sku,units,damaged', id => {
    const sku = randomInt(10), units = randomInt(-250, 240), damaged = randomInt(12);
    stock[sku] += units - damaged;
    if (stock[sku] < 0) stockouts[sku]++;
    return [id, sku, units, damaged];
  }, tableBytes);
  return {
    ...data, kind: 'inventory-forecast', result: { endingStock: stock, stockouts },
    instruction: 'Audit inventory in event order. Initial stock (SKU 0 through 9) is ' + JSON.stringify(initial)
      + '. Apply units-damaged without clamping. Return endingStock and stockouts arrays, where stockouts counts events leaving their SKU below zero. Explain the largest deficits and reconciliations.',
  };
}

function reliability(tableBytes) {
  const workers = zeros(10), breaches = zeros(10);
  const data = table('interval,region,primary,backup,retry,workerCapacity', id => {
    const region = randomInt(10), primary = randomInt(5000, 100000), backup = randomInt(200, 5000);
    const retry = randomInt(50, 2000), workerCapacity = randomInt(80, 500);
    const required = Math.ceil((primary + backup + retry) / workerCapacity);
    workers[region] = Math.max(workers[region], required);
    if (required > 350) breaches[region]++;
    return [id, region, primary, backup, retry, workerCapacity];
  }, tableBytes);
  return {
    ...data, kind: 'reliability-design', result: { workers, breaches },
    instruction: 'For regions 0 through 9, return workers (peak required workers across observations) and breaches (observations requiring more than 350 workers). Required workers is ceil((primary+backup+retry)/workerCapacity). Design a rollout with queue backpressure, regional failover and validation checks.',
  };
}

const generators = [ledger, dependencies, optimization, incidents, inventory, reliability, ...scenarioGenerators];
export const TASK_POOL_SIZE = generators.length;

let remainingCategories = [];
let lastCategory;

function nextCategory() {
  if (remainingCategories.length === 0) {
    remainingCategories = generators.map((_, index) => index);
    // Avoid repeating the last draw at a cycle boundary.
    const firstChoices = remainingCategories.filter(category => category !== lastCategory);
    const first = firstChoices[randomInt(firstChoices.length)];
    remainingCategories.splice(first, 1);
    lastCategory = first;
    return first;
  }
  const [category] = remainingCategories.splice(randomInt(remainingCategories.length), 1);
  lastCategory = category;
  return category;
}

export function randomTask({ category = nextCategory(), tableBytes } = {}) {
  const { csv, rowCount, kind, instruction, result } = generators[category](tableBytes);
  const prompt = [
    'Solve this engineering benchmark from synthetic public data. Process all rows, then check your result.',
    instruction,
    'Return one JSON object with exactly two keys: result and analysis. Put the exact answer in result.',
    'Use analysis for a detailed, concrete explanation with representative worked checks. Do not copy the dataset or use tools.',
    '',
    csv,
    '',
    '/no_think',
  ].join('\n');
  return {
    id: randomUUID(), category, kind, prompt, maxTokens: MAX_OUTPUT_TOKENS, expected: JSON.stringify(result),
    assessmentMode: 'result-json', workloadVersion: 4, inputRows: rowCount,
  };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

export function assessOutput(task, reply) {
  if (typeof reply !== 'string') return { format: 'unverified', correct: false };
  const text = reply.trim();
  let correct = text === task.expected;
  if (task.assessmentMode === 'result-json') {
    try {
      const got = JSON.parse(text.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, ''));
      correct = JSON.stringify(canonical(got.result)) === JSON.stringify(canonical(JSON.parse(task.expected)))
        && typeof got.analysis === 'string' && got.analysis.trim().length > 0;
    } catch { correct = false; }
  } else if (task.kind === 'sorting' || task.kind === 'structured-extraction') {
    try {
      const got = JSON.parse(text);
      const want = JSON.parse(task.expected);
      correct = task.kind === 'sorting' ? JSON.stringify(got) === JSON.stringify(want)
        : got.product === want.product && got.quantity === want.quantity && Object.keys(got).length === 2;
    } catch { correct = false; }
  }
  return { format: correct ? 'exact' : 'does-not-match', correct };
}
