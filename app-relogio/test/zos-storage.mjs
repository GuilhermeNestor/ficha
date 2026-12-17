export const memoria = new Map();
export class LocalStorage {
  getItem(k) { return memoria.has(k) ? memoria.get(k) : null; }
  setItem(k, v) { memoria.set(k, String(v)); }
  removeItem(k) { memoria.delete(k); }
}
