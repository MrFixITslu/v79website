import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
test("native encrypted storage preserves legacy estimates and requires explicit classification",()=>{
 const repo=process.cwd(),tmp=fs.mkdtempSync(path.join(os.tmpdir(),"v79-pipeline-fixture-"));
 try {
 const script=`import assert from "node:assert/strict";
 import {CRMStorage} from ${JSON.stringify(path.join(repo,"server/crm_storage.ts"))};
 const crm=new CRMStorage();
 const add=(name,fields={})=>crm.addLead({name,company:name,email:name+"@example.invalid",...fields},"Synthetic QA").lead;
 const legacy=add("legacy",{estimatedValue:500});
 assert.equal(legacy.estimatedCurrency,null);
 const manual=add("manual",{estimatedValue:0,estimatedCurrency:"USD"});
 assert.equal(manual.estimatedValue,0);assert.equal(manual.estimatedCurrency,"USD");
 assert.throws(()=>add("bad",{estimatedValue:12,estimatedCurrency:"EUR"}),/Invalid classified estimate/);
 assert.throws(()=>crm.updateLead(legacy.id,{estimatedCurrency:"XCD",estimatedValue:-1}),/Invalid classified estimate/);
 crm.updateLead(legacy.id,{estimatedValue:500,estimatedCurrency:"XCD"});
 assert.equal(crm.getLeadById(legacy.id).estimatedCurrency,"XCD");
 assert.equal(crm.getMetrics().openPipeline.xcdMinor,50000);
 crm.updateLead(legacy.id,{estimatedValue:600});
 assert.equal(crm.getLeadById(legacy.id).estimatedCurrency,null);
 assert.equal(crm.getMetrics().openPipeline.xcdMinor,null);
 crm.convertLeadToClient(manual.id,{contractValue:149,contractCurrency:"XCD"});
 assert.equal(crm.getLeadById(manual.id).estimatedCurrency,"XCD");
 assert.equal(crm.getMetrics().openPipeline.openCount,1);
 assert.equal(crm.getLeadById(legacy.id).estimatedValue,600);
 `;
 const r=spawnSync(process.execPath,["--import",path.join(repo,"node_modules/tsx/dist/loader.mjs"),"--input-type=module","-e",script],{cwd:tmp,env:{...process.env,ENCRYPTION_KEY:"a".repeat(64)},encoding:"utf8",timeout:20000});
 assert.equal(r.status,0,r.stderr);
 }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});
