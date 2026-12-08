// Append-only activity log (ring of the last 2000 entries).
import { JsonStore } from './store.js';
import { paths } from './config.js';

const store = new JsonStore(paths.activity(), { events: [] });

export async function logActivity(event) {
  await store.update((data) => {
    data.events.push({ ts: new Date().toISOString(), ...event });
    if (data.events.length > 2000) data.events = data.events.slice(-2000);
    return data;
  });
}

export function listActivity(limit = 200) {
  return store.read().events.slice(-limit).reverse();
}
