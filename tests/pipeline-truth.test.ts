import test from "node:test";
import assert from "node:assert/strict";
import {openPipelineTotals,estimateMinor,estimateLabel} from "../src/crm/pipelineTruth";
const row=(id:number,estimatedValue:number|undefined,estimatedCurrency?:"XCD"|"USD",patch:any={})=>({id,estimatedValue,estimatedCurrency,status:"Active",stage:"Qualified",isArchived:false,isConverted:false,...patch} as any);
test("open pipeline excludes closed, merged, flagged duplicates, converted and archived records",()=>{
 const rows=[row(1,120.25,"XCD"),row(2,10,"USD"),row(3,40),row(4,500,"XCD",{stage:"Won"}),row(5,600,"XCD",{stage:"Lost"}),row(6,800,"XCD",{isConverted:true}),row(7,900,"XCD",{isArchived:true}),row(8,100,"XCD",{mergedIntoLeadId:1}),row(9,100,"XCD",{duplicateOfLeadId:1}),row(10,500,"XCD",{status:"Archived"})];
 assert.deepEqual(openPipelineTotals(rows),{openCount:3,classifiedCount:2,unclassifiedCount:1,xcdMinor:12025,usdMinor:1000,status:"partial"});
});
test("unknown currency and missing amounts never become zero",()=>{
 assert.deepEqual(openPipelineTotals([row(1,500),row(2,undefined,"USD")]),{openCount:2,classifiedCount:0,unclassifiedCount:2,xcdMinor:null,usdMinor:null,status:"partial"});
 assert.equal(openPipelineTotals([row(1,0,"XCD")]).xcdMinor,0);
 assert.equal(openPipelineTotals([]).status,"complete");
});
test("invalid money, duplicate IDs and aggregate overflow fail closed",()=>{
 for(const v of [undefined,null,"3",NaN,Infinity,-1,0.123])assert.equal(estimateMinor(v),null);
 assert.equal(estimateMinor(0.29),29);
 assert.equal(openPipelineTotals([row(1,1,"XCD"),row(1,2,"XCD")]).status,"unavailable");
 assert.equal(openPipelineTotals([row(1,50000000000000,"XCD"),row(2,50000000000000,"XCD")]).status,"unavailable");
});
test("estimate labels show uncertainty rather than assumed XCD",()=>{
 assert.match(estimateLabel(row(1,500)),/currency unclassified/);
 assert.match(estimateLabel(row(2,20,"USD")),/USD/);
 assert.equal(estimateLabel(row(3,undefined)), "Estimate unavailable");
});
