import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {Sessions} from '../../docker/secure/auth.mjs';
import {forwardPrivateResponse} from '../../docker/secure/proxy.mjs';
function fixture(){let now=0,activity=0;const sessions=new Sessions({idleMs:10,absoluteMs:25,now:()=>now}),token=sessions.issue();const upstream=new PassThrough(),downstream=new PassThrough();downstream.resume();forwardPrivateResponse(upstream,downstream,{authorize:()=>sessions.check(token),onActivity:()=>{activity++;}});return{upstream,downstream,sessions,at:n=>{now=n;},activity:()=>activity};}
test('active streamed bytes extend idle activity but never the absolute session limit',async()=>{
 const f=fixture();f.at(9);f.upstream.write(': heartbeat\n\n');f.at(18);f.upstream.write(': heartbeat\n\n');assert.equal(f.activity(),2);assert.equal(f.downstream.destroyed,false);
 f.at(25);f.upstream.write('must not pass');await tick();assert.equal(f.downstream.destroyed,true);assert.equal(f.activity(),2);
});
test('lock revocation and idle expiry close a live response without reviving authentication',async()=>{
 for(const mode of ['lock','idle']){const f=fixture();if(mode==='lock')f.sessions.clear();else f.at(10);f.upstream.write('private');await tick();assert.equal(f.downstream.destroyed,true);assert.equal(f.activity(),0);}
});
test('upstream truncation cannot leave the browser waiting for a completed response',async()=>{
 for(const mode of ['aborted','error','close']){const f=fixture();f.upstream.write('partial');if(mode==='close')f.upstream.destroy();else f.upstream.emit(mode,mode==='error'?Error('fictional failure'):undefined);await tick();assert.equal(f.downstream.destroyed,true);f.upstream.destroy();}
});
test('a complete upstream response ends normally',async()=>{
 const f=fixture();f.upstream.complete=true;f.upstream.end('complete');await tick();assert.equal(f.downstream.writableFinished,true);
});
