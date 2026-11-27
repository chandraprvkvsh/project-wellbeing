import {afterEach,expect,it,vi} from 'vitest';
import {publicResearchQuestion} from '@/server/orchestrator/local-research';
import {resetEnvCache} from '@/server/config';
import type {AIProvider} from '@/server/ai/provider';
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllEnvs();resetEnvCache();});
it('allows a slower remote privacy minimization without sending raw input to search',async()=>{
 vi.useFakeTimers();vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>{const c=new AbortController();setTimeout(()=>c.abort(),ms);return c.signal;});vi.stubEnv('AI_PROVIDER','remote');resetEnvCache();
 const ai={generateJSON:()=>new Promise(resolve=>setTimeout(()=>resolve({data:{question:'What public guidance helps with stress?'}}),45000))} as unknown as AIProvider;
 const pending=publicResearchQuestion(ai,'Private fictional circumstances',new AbortController().signal);
 await vi.advanceTimersByTimeAsync(46000);
 expect(await pending).toBe('What public guidance helps with stress?');
});
it('does not return an unminimized private question when minimization fails',async()=>{
 const ai={generateJSON:async()=>{throw Error('fictional failure');}} as unknown as AIProvider;
 expect(await publicResearchQuestion(ai,'My private fictional circumstances',new AbortController().signal)).toBeNull();
});
it('retries an unusable rewrite once while never passing first-person text to search',async()=>{
 let calls=0;const ai={generateJSON:async()=>({data:{question:++calls===1?'What should I do about stress?':'What public guidance helps adults manage stress?'}})} as unknown as AIProvider;
 expect(await publicResearchQuestion(ai,'Fictional private question',new AbortController().signal)).toBe('What public guidance helps adults manage stress?');expect(calls).toBe(2);
});
it('keeps unusable rewrites fail-closed after the bounded retry',async()=>{
 let calls=0;const ai={generateJSON:async()=>{calls++;return {data:{question:null}};}} as unknown as AIProvider;
 expect(await publicResearchQuestion(ai,'Fictional private question',new AbortController().signal)).toBeNull();expect(calls).toBe(2);
});
