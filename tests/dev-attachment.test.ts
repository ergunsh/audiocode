import assert from 'node:assert/strict';
import test from 'node:test';
import {AttachmentCapabilities,ATTACHMENT_TTL_MS,MAX_ATTACHMENTS} from '../packages/sdk/src/dev/attachment.js';
test('initial capability is single-use and independent of fresh attachment consumption',()=>{
 const store=new AttachmentCapabilities('human');const fresh=store.issue('agent');
 assert.equal(store.consume(store.initial),'human');assert.throws(()=>store.consume(store.initial),{code:'INVALID_CAPABILITY'});
 assert.equal(store.consume(fresh.capability),'agent');assert.throws(()=>store.consume(fresh.capability),{code:'INVALID_CAPABILITY'});
 assert.throws(()=>store.consume({}),{code:'INVALID_CAPABILITY'});
});
test('fresh capabilities expire exactly at the bound and reclaim bounded outstanding capacity',()=>{
 let now=1000;const store=new AttachmentCapabilities(null,()=>now);
 const values=Array.from({length:MAX_ATTACHMENTS},()=>store.issue(null));
 assert.equal(new Set(values.map(x=>x.capability)).size,MAX_ATTACHMENTS);
 assert.throws(()=>store.issue(null),{code:'RESOURCE_LIMIT'});
 now+=ATTACHMENT_TTL_MS;assert.throws(()=>store.consume(values[0]!.capability),{code:'INVALID_CAPABILITY'});
 const next=store.issue('next');assert.equal(store.consume(next.capability),'next');
 // Existing startup-token semantics survive expiration of independently issued tokens.
 assert.equal(store.consume(store.initial),null);
});
