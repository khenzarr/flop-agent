import { randomInt } from 'node:crypto';

const TABLE_BYTES = 28 * 1024;
const GROUPS = 8;

export function table(header, nextRow, targetBytes = TABLE_BYTES) {
  const rows = [header];
  let bytes = header.length;
  while (bytes < targetBytes) {
    const row = nextRow(rows.length).join(',');
    rows.push(row);
    bytes += row.length + 1;
  }
  return { csv: rows.join('\n'), rowCount: rows.length - 1 };
}

const domains = [
  { name: 'energy-dispatch', description: 'Grid dispatch readings', group: 'zone', baseline: 'scheduledKw', observed: 'deliveredKw' },
  { name: 'freight-load', description: 'Freight load inspections', group: 'terminal', baseline: 'declaredKg', observed: 'measuredKg' },
  { name: 'warehouse-picking', description: 'Warehouse picking batches', group: 'aisle', baseline: 'plannedPicks', observed: 'completedPicks' },
  { name: 'manufacturing-yield', description: 'Manufacturing yield batches', group: 'line', baseline: 'targetUnits', observed: 'acceptedUnits' },
  { name: 'cache-telemetry', description: 'Cache latency measurements', group: 'cluster', baseline: 'targetMicros', observed: 'measuredMicros' },
  { name: 'rail-timetable', description: 'Rail travel measurements', group: 'corridor', baseline: 'scheduledSeconds', observed: 'actualSeconds' },
  { name: 'water-treatment', description: 'Water treatment throughput measurements', group: 'plant', baseline: 'targetLiters', observed: 'treatedLiters' },
  { name: 'billing-audit', description: 'Billing reconciliation entries', group: 'office', baseline: 'contractCents', observed: 'billedCents' },
  { name: 'storage-replication', description: 'Storage replication checkpoints', group: 'shard', baseline: 'plannedBlocks', observed: 'copiedBlocks' },
  { name: 'battery-testing', description: 'Battery load trials', group: 'bench', baseline: 'ratedMilliwatts', observed: 'measuredMilliwatts' },
];

const perGroup = fn => Array.from({ length: GROUPS }, (_, group) => fn(group));
const sum = (rows, measure) => rows.reduce((total, row) => total + measure(row), 0);

const analyses = [
  {
    name: 'weighted-deviation',
    instructions: 'Return weightedDelta and exposureTotal arrays by group. weightedDelta is the signed sum of delta times weight. exposureTotal is the sum of weight.',
    result: groups => ({
      weightedDelta: groups.map(rows => sum(rows, row => row.delta * row.weight)),
      exposureTotal: groups.map(rows => sum(rows, row => row.weight)),
    }),
  },
  {
    name: 'tail-errors',
    instructions: 'Return p95Absolute and extremeCount arrays. Within each group sort absolute delta ascending, then take the 1-based item ceil(0.95 * count). extremeCount counts absolute deltas strictly greater than 8000.',
    result: groups => ({
      p95Absolute: groups.map(rows => {
        const sorted = rows.map(row => Math.abs(row.delta)).sort((a, b) => a - b);
        return sorted[Math.floor((95 * sorted.length + 99) / 100) - 1] ?? 0;
      }),
      extremeCount: groups.map(rows => rows.filter(row => Math.abs(row.delta) > 8000).length),
    }),
  },
  {
    name: 'flagged-impact',
    instructions: 'Return flaggedCount and unflaggedImpact arrays. Count rows whose flag is 1. For rows whose flag is 0 and absolute delta is at least 3000, sum weight times absolute delta.',
    result: groups => ({
      flaggedCount: groups.map(rows => sum(rows, row => row.flag)),
      unflaggedImpact: groups.map(rows => sum(rows, row => !row.flag && Math.abs(row.delta) >= 3000 ? row.weight * Math.abs(row.delta) : 0)),
    }),
  },
  {
    name: 'worst-sliding-window',
    instructions: 'For each group, in original row order, find the lowest sum of exactly seven consecutive deltas. Return arrays worstSum and startRecord, using the earliest starting record ID on ties. Use 0 and 0 if a group has fewer than seven rows.',
    result: groups => {
      const worstSum = [], startRecord = [];
      for (const rows of groups) {
        let window = 0, worst = Infinity, start = 0;
        for (let index = 0; index < rows.length; index++) {
          window += rows[index].delta;
          if (index >= 7) window -= rows[index - 7].delta;
          if (index >= 6 && window < worst) {
            worst = window;
            start = rows[index - 6].id;
          }
        }
        worstSum.push(start ? worst : 0);
        startRecord.push(start);
      }
      return { worstSum, startRecord };
    },
  },
  {
    name: 'cumulative-drawdown',
    instructions: 'In each group, start cumulative delta and peak at zero. Accumulate the deltas in original order and track the running peak. Return maximumDrawdown (largest peak minus cumulative delta) and finalBalance arrays.',
    result: groups => {
      const maximumDrawdown = [], finalBalance = [];
      for (const rows of groups) {
        let cumulative = 0, peak = 0, drawdown = 0;
        for (const row of rows) {
          cumulative += row.delta;
          peak = Math.max(peak, cumulative);
          drawdown = Math.max(drawdown, peak - cumulative);
        }
        maximumDrawdown.push(drawdown);
        finalBalance.push(cumulative);
      }
      return { maximumDrawdown, finalBalance };
    },
  },
  {
    name: 'threshold-crossings',
    instructions: 'In original order per group, classify each row as high when delta is at least 4000. Return upCrossings and downCrossings arrays counting adjacent low-to-high and high-to-low changes. The first observation is not a crossing.',
    result: groups => {
      const upCrossings = [], downCrossings = [];
      for (const rows of groups) {
        let previous, up = 0, down = 0;
        for (const { delta } of rows) {
          const high = delta >= 4000;
          if (previous === false && high) up++;
          if (previous === true && !high) down++;
          previous = high;
        }
        upCrossings.push(up);
        downCrossings.push(down);
      }
      return { upCrossings, downCrossings };
    },
  },
  {
    name: 'consecutive-deficits',
    instructions: 'Within each group find the longest consecutive run of rows whose delta is strictly negative, in original order. Return longestRun and endRecord arrays. Break ties by earliest ending record; use 0 and 0 if there is no deficit.',
    result: groups => {
      const longestRun = [], endRecord = [];
      for (const rows of groups) {
        let length = 0, longest = 0, end = 0;
        for (const row of rows) {
          length = row.delta < 0 ? length + 1 : 0;
          if (length > longest) {
            longest = length;
            end = row.id;
          }
        }
        longestRun.push(longest);
        endRecord.push(end);
      }
      return { longestRun, endRecord };
    },
  },
  {
    name: 'split-period-change',
    instructions: 'Split the entire table at floor(total rows / 2). Record IDs up to that boundary are early. Return earlyWeighted and lateWeighted arrays with sum of weight times delta per group in each half.',
    result: (groups, total) => {
      const boundary = Math.floor(total / 2);
      return {
        earlyWeighted: groups.map(rows => sum(rows, row => row.id <= boundary ? row.delta * row.weight : 0)),
        lateWeighted: groups.map(rows => sum(rows, row => row.id > boundary ? row.delta * row.weight : 0)),
      };
    },
  },
  {
    name: 'flagged-histogram',
    instructions: 'Return flaggedHistogram, an array of eight arrays of four counts in group order. Include only rows whose flag is 1. Count delta < -5000, -5000 <= delta < 0, 0 <= delta < 5000, and delta >= 5000, in that bin order.',
    result: groups => ({
      flaggedHistogram: groups.map(rows => {
        const bins = [0, 0, 0, 0];
        for (const { delta, flag } of rows) {
          if (flag) bins[delta < -5000 ? 0 : delta < 0 ? 1 : delta < 5000 ? 2 : 3]++;
        }
        return bins;
      }),
    }),
  },
  {
    name: 'prior-reading-deviations',
    instructions: 'In original order per group, compare each observed value to the previous observed value in that group. Return largestChange (largest absolute difference), changeRecord (record ID of the later observation, earliest on ties), and increases (strict increases). Use 0 for largestChange and changeRecord when fewer than two readings exist.',
    result: groups => {
      const largestChange = [], changeRecord = [], increases = [];
      for (const rows of groups) {
        let largest = -1, record = 0, ups = 0;
        for (let index = 1; index < rows.length; index++) {
          const change = rows[index].observed - rows[index - 1].observed;
          if (Math.abs(change) > largest) {
            largest = Math.abs(change);
            record = rows[index].id;
          }
          if (change > 0) ups++;
        }
        largestChange.push(Math.max(0, largest));
        changeRecord.push(record);
        increases.push(ups);
      }
      return { largestChange, changeRecord, increases };
    },
  },
];

function scenario(domain, analysis, tableBytes) {
  const groups = perGroup(() => []);
  const data = table(['record', domain.group, domain.baseline, domain.observed, 'weight', 'flag'].join(','), id => {
    // Each group receives readings in every block of eight rows. All values are synthetic.
    const group = (id - 1) % GROUPS;
    const baseline = randomInt(10000, 100000), delta = randomInt(-9000, 9001);
    const observed = baseline + delta, weight = randomInt(1, 1000), flag = randomInt(5) === 0 ? 1 : 0;
    groups[group].push({ id, observed, delta, weight, flag });
    return [id, group, baseline, observed, weight, flag];
  }, tableBytes);
  return {
    ...data,
    kind: domain.name + '-' + analysis.name,
    instruction: domain.description + '. Group field: ' + domain.group + '. Array indices follow group IDs 0 through 7. '
      + 'Define delta as ' + domain.observed + ' minus ' + domain.baseline + '. ' + analysis.instructions
      + ' Show representative calculations and checks in the analysis field.',
    result: analysis.result(groups, data.rowCount),
  };
}

export const scenarioGenerators = domains.flatMap(domain => analyses.map(analysis => tableBytes => scenario(domain, analysis, tableBytes)));
