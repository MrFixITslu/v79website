import type { CRMLead } from "./types";
export type EstimateCurrency = "XCD" | "USD";
export type PipelineTotals = {
  openCount:number; classifiedCount:number; unclassifiedCount:number;
  xcdMinor:number|null; usdMinor:number|null; status:"complete"|"partial"|"unavailable";
};
export function estimateMinor(value:unknown):number|null {
  if(typeof value!=="number" || !Number.isFinite(value) || value<0)return null;
  const cents=Math.round(value*100);
  return Number.isSafeInteger(cents)&&Math.abs(value-cents/100)<1e-8 ? cents : null;
}
export function validEstimateCurrency(value:unknown):value is EstimateCurrency {
  return value==="XCD"||value==="USD";
}
const openStages=new Set(["New","Researching","Contacted","Qualified","Meeting Scheduled","Proposal/Quote Sent","Negotiation"]);
export function isOpenOpportunity(lead:CRMLead):boolean {
  return lead.status==="Active" && lead.isArchived!==true && lead.isConverted!==true &&
    lead.mergedIntoLeadId==null && lead.duplicateOfLeadId==null && openStages.has(lead.stage);
}
export function openPipelineTotals(leads:CRMLead[]):PipelineTotals {
  const rows=leads.filter(isOpenOpportunity);
  const unavailable=():PipelineTotals=>({openCount:rows.length,classifiedCount:0,unclassifiedCount:rows.length,xcdMinor:null,usdMinor:null,status:"unavailable"});
  const ids=new Set<number>();
  let xcd=0,usd=0,classified=0,xcdCount=0,usdCount=0;
  for(const row of rows){
    if(!Number.isSafeInteger(row.id)||row.id<=0||ids.has(row.id))return unavailable();
    ids.add(row.id);
    const amount=estimateMinor(row.estimatedValue);
    if(amount===null||!validEstimateCurrency(row.estimatedCurrency))continue;
    if(row.estimatedCurrency==="XCD"){xcd+=amount;xcdCount++;}else{usd+=amount;usdCount++;}
    if(!Number.isSafeInteger(xcd)||!Number.isSafeInteger(usd))return unavailable();
    classified++;
  }
  return {openCount:rows.length,classifiedCount:classified,unclassifiedCount:rows.length-classified,
    xcdMinor:xcdCount||rows.length===0?xcd:null,usdMinor:usdCount||rows.length===0?usd:null,
    status:classified===rows.length?"complete":"partial"};
}
export function estimateLabel(lead:Pick<CRMLead,"estimatedValue"|"estimatedCurrency">):string {
  const amount=estimateMinor(lead.estimatedValue);
  if(amount===null)return "Estimate unavailable";
  return validEstimateCurrency(lead.estimatedCurrency)?
    new Intl.NumberFormat("en-LC",{style:"currency",currency:lead.estimatedCurrency,currencyDisplay:"code"}).format(amount/100):
    new Intl.NumberFormat("en-LC",{minimumFractionDigits:2,maximumFractionDigits:2}).format(amount/100)+" (currency unclassified)";
}
export function pipelineCurrencyLabel(amount:number|null,currency:EstimateCurrency):string {
  return amount===null?"Not classified":new Intl.NumberFormat("en-LC",{style:"currency",currency,currencyDisplay:"code"}).format(amount/100);
}
