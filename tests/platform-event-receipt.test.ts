import test from 'node:test';
import assert from 'node:assert/strict';
import {deliverPlatformEvent} from '../server/platformEvents.ts';
const event={id:'00000000-0000-4000-8000-000000000001',type:'lead.created',version:1 as const,occurredAt:'2026-12-01T00:00:00Z',organizationRef:'fixture-org',subjectId:'1',payload:{leadId:1}};
const receipt={id:event.id,state:'received',duplicate:false,executionEnabled:false};
function fixture(t:any,response:Response){
 const previous=globalThis.fetch;
 const keys=['V79_HUB_EVENT_URL','V79_HUB_EVENT_SECRET','V79_HUB_ORGANIZATION_REF'] as const;
 const saved=keys.map(k=>process.env[k]);
 process.env.V79_HUB_EVENT_URL='https://hub.example.invalid/api/platform/events';
 process.env.V79_HUB_EVENT_SECRET='synthetic-fixture-key-not-production';
 process.env.V79_HUB_ORGANIZATION_REF='fixture-org';
 const requests:RequestInit[]=[];
 globalThis.fetch=async(_url,options)=>{requests.push(options!);return response;};
 t.after(()=>{globalThis.fetch=previous;keys.forEach((k,i)=>{if(saved[i]===undefined)delete process.env[k];else process.env[k]=saved[i];});});
 return requests;
}
test('delivery requires matching durable receipt and does not follow redirects',async t=>{
 const requests=fixture(t,Response.json(receipt,{status:201}));
 assert.equal(await deliverPlatformEvent(event),'sent');
 assert.equal(requests.length,1);assert.equal(requests[0].redirect,'error');
});
test('exact duplicate receipt remains successful',async t=>{
 fixture(t,Response.json({...receipt,duplicate:true},{status:200}));
 assert.equal(await deliverPlatformEvent(event),'sent');
});
for(const [label,payload] of [['unrelated acknowledgement',{...receipt,id:'other'}],['incomplete acknowledgement',{id:event.id}],['execution mismatch',{...receipt,executionEnabled:true}]] as const){
 test(label+' remains pending',async t=>{fixture(t,Response.json(payload,{status:201}));assert.equal(await deliverPlatformEvent(event),'pending');});
}
test('unexpected HTML success remains pending',async t=>{fixture(t,new Response('<html>fixture</html>',{status:200}));assert.equal(await deliverPlatformEvent(event),'pending');});
test('retryable service error remains pending',async t=>{fixture(t,Response.json({error:'synthetic'},{status:503}));assert.equal(await deliverPlatformEvent(event),'pending');});
