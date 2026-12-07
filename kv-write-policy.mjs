// Content-only fingerprints: object insertion order and cache timestamps must not
// turn a read into a write. Array order remains meaningful unless a caller sorts it.
export function stableJson(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

export async function contentHash(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stableJson(value)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

const queues = new WeakMap();
export function withKvKeyLock(kv, key, task) {
  let pending = queues.get(kv);
  if (!pending) { pending = new Map(); queues.set(kv, pending); }
  const next = (pending.get(key) || Promise.resolve()).catch(() => {}).then(task);
  pending.set(key, next);
  return next.finally(() => { if (pending.get(key) === next) pending.delete(key); });
}

export async function readKvEntry(kv, key) {
  if (typeof kv.getWithMetadata === 'function') return kv.getWithMetadata(key, 'json');
  const raw = await kv.get(key, 'json');
  return { value: typeof raw === 'string' ? JSON.parse(raw) : raw, metadata: null };
}

const failures = new WeakMap();
export async function putKvIfChanged(kv, key, value, comparable, reason) {
  if (!kv) return false;
  return withKvKeyLock(kv, key, async () => {
    let cooldown = failures.get(kv);
    if (!cooldown) { cooldown = new Map(); failures.set(kv, cooldown); }
    if ((cooldown.get(key) || 0) > Date.now()) return false;
    try {
      const previous = await readKvEntry(kv, key);
      const hash = await contentHash(comparable(value));
      const oldHash = previous.metadata?.contentHash || (previous.value == null ? null : await contentHash(comparable(previous.value)));
      if (hash === oldHash) return false;
      // Callers use fixed cache/index keys only; never pass an instance/credential key.
      console.log(`kv-write ${key} ${reason}`);
      await kv.put(key, JSON.stringify(value), { metadata: { contentHash: hash } });
      return true;
    } catch {
      cooldown.set(key, Date.now() + 5 * 60_000);
      console.error(`kv-cache-write-failed ${key}`);
      return false;
    }
  });
}
