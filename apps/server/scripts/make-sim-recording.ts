/**
 * Write a SIMULATED hub recording (contract-A lines) for a rehearsal with no hardware:
 *
 *   npm run sim-recording -w apps/server -- [--kind demo|fall] [--out recordings/sim-demo.jsonl] [--seed 3]
 *   npm run serve -- --replay apps/server/recordings/sim-demo.jsonl
 *
 * The scenarios are described in src/sim/scenario.ts. Nothing in the file comes from a real sensor.
 * `recordings/` is git-ignored. An existing file is not overwritten.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { buildScenario, toJsonl, type ScenarioKind } from '../src/sim/scenario.js';

const { values } = parseArgs({ options: { kind: { type: 'string' }, out: { type: 'string' }, seed: { type: 'string' }, config: { type: 'string' } } });
const kind = (values.kind ?? 'demo') as ScenarioKind;
if (kind !== 'demo' && kind !== 'fall') throw new Error(`--kind must be demo or fall, got ${kind}`);
const out = resolve(values.out ?? `recordings/sim-${kind}.jsonl`);
if (existsSync(out)) throw new Error(`${out} exists; not overwriting it`);
const config = loadConfig(values.config);
const sc = buildScenario({ kind, mount: config.tracker, seed: Number(values.seed ?? 3), spotDwellS: config.stillnessWarnS + config.escalationS + 7 });
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, toJsonl(sc.lines));
const m = sc.marks;
const s = (ms: number) => ((ms - m.firstMs) / 1000).toFixed(1);
process.stdout.write(
  `wrote ${sc.lines.length} lines (${((m.lastMs - m.firstMs) / 1000).toFixed(0)} s, SIMULATED) to ${out}\n` +
    `person enters ${s(m.enterMs)} s, still at [${m.spot.join(', ')}] from ${s(m.spotStop.startMs)} to ${s(m.spotStop.endMs)} s` +
    (m.chairStop ? `, chair ${s(m.chairStop.startMs)}-${s(m.chairStop.endMs)} s` : '') +
    (m.radarDropout ? `, radar silent ${s(m.radarDropout.startMs)}-${s(m.radarDropout.endMs)} s` : '') +
    (m.down ? `, sudden movement at ${s(m.dropMs!)} s, below the LiDAR plane ${s(m.down.startMs)}-${s(m.down.endMs)} s` : '') +
    `, leaves ${s(m.exitMs)} s\n`,
);
