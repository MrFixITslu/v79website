import test from 'node:test';
import assert from 'node:assert/strict';
import {requiresDurableCommitment,allowsNewConversionDelivery} from '../server/commercial-conversion-policy.mjs';
const portal='hub-portal:00000000-0000-4000-8000-000000000001';
test('missing local outbox cannot downgrade a potentially committed portal conversion when the flag is off',()=>{
 assert.equal(requiresDurableCommitment(portal,undefined,false),true);
 assert.equal(requiresDurableCommitment(portal,{payload:null},false),true);
 assert.equal(allowsNewConversionDelivery(portal,null),false);
 assert.equal(allowsNewConversionDelivery(portal,{state:'approved'}),false);
 assert.equal(allowsNewConversionDelivery(portal,{state:'committed'}),true);
});
test('an existing commitment always recovers through the authoritative endpoint',()=>{
 assert.equal(requiresDurableCommitment(portal,{commitmentId:'fixture',payload:{version:2}},false),true);
});
test('historical stored legacy deliveries remain eligible for the existing legacy retry path only while disabled',()=>{
 const prior={payload:{version:2}};
 assert.equal(requiresDurableCommitment(portal,prior,false),false);
 assert.equal(requiresDurableCommitment(portal,prior,true),true);
 // Existing retry is separate; the new-delivery guard denies a new legacy record.
 assert.equal(allowsNewConversionDelivery(portal,{state:'approved'}),false);
});
test('non-portal manual proposals preserve their existing path',()=>{
 assert.equal(requiresDurableCommitment('signed-paper-1',undefined,false),false);
 assert.equal(requiresDurableCommitment('signed-paper-1',undefined,true),false);
 assert.equal(allowsNewConversionDelivery('signed-paper-1',null),true);
});
