import { expect, it } from 'vitest';
import { abortable } from '@/server/util/abort';
it('settles queued work promptly and consumes later rejection', async () => {
 const controller = new AbortController(); let reject!: (e: Error) => void;
 const work = new Promise<never>((_, r) => { reject = r; });
 const result = abortable(work, controller.signal);controller.abort(new Error('deadline'));
 await expect(result).rejects.toThrow('deadline'); reject(new Error('late failure'));
});
it('returns completed work without waiting for timeout', async () => {
 expect(await abortable(Promise.resolve('done'), new AbortController().signal)).toBe('done');
});
