import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dataDir = fileURLToPath(new URL('../data/', import.meta.url));
const destination = fileURLToPath(new URL('../data/agy-quota.json', import.meta.url));
const temporary = `${destination}.${process.pid}.tmp`;

try {
  const { quota } = JSON.parse(readFileSync(0, 'utf8'));
  if (quota && typeof quota === 'object') {
    const buckets = Object.fromEntries(Object.entries(quota).flatMap(([id, bucket]) => {
      if (!bucket || typeof bucket !== 'object') return [];
      const { remaining_fraction, remaining_amount, reset_time, disabled } = bucket;
      if (!Number.isFinite(remaining_fraction) && !Number.isFinite(remaining_amount)) return [];
      return [[id, {
        remaining_fraction: Number.isFinite(remaining_fraction) ? remaining_fraction : undefined,
        remaining_amount: Number.isFinite(remaining_amount) ? remaining_amount : undefined,
        reset_time: typeof reset_time === 'string' ? reset_time : undefined,
        disabled: disabled === true
      }]];
    }));
    if (Object.keys(buckets).length) {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(temporary, JSON.stringify({ updatedAt: new Date().toISOString(), quota: buckets }), { flag: 'wx' });
      renameSync(temporary, destination);
    }
  }
} catch {
  try { unlinkSync(temporary); } catch { /* The snapshot was not written. */ }
}
