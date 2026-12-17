import {checkinPayload} from "./checkin.ts";
Deno.test("follow-ups never copy private titles or subscription keys",()=>{
 const job={title:"Confidential",authSecret:"Secret",ownerId:"o",blockId:"paper:a",date:"2026-12-01",tag:"stable"};
 const notice=checkinPayload(job);
 if(/Confidential|Secret/.test(JSON.stringify(notice))||notice.tag!=="mew-stable"||notice.blockId!==job.blockId)throw Error("check-in metadata");
});