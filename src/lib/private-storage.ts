// Sensitive drafts stay in this page's memory in secure builds. Browser storage can be saved to disk.
const values = new Map<string, string>();
export const privateStorage = {
  get length() { return values.size; },
  key: (i: number) => [...values.keys()][i] ?? null,
  getItem: (k: string) => values.get(k) ?? null,
  setItem: (k: string, v: string) => { values.set(k, v); },
  removeItem: (k: string) => { values.delete(k); },
  clear: () => { values.clear(); },
};
export const sensitiveStorage = () => process.env.NEXT_PUBLIC_SECURE_MODE === '1' ? privateStorage : localStorage;
