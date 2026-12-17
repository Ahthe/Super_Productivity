import {composeCoachPrompt,inferEdgeIntent} from "./compose.ts";
Deno.test("accountability stays direct, kind and evidence-based",()=>{
 const guide=composeCoachPrompt(inferEdgeIntent("Scold me, I keep procrastinating"));
 for(const fact of ["never rude","Never label the user lazy","patterns.repeatedMissed","proof of failure","exhausted","ten minutes","muhasabah"]){
 if(!guide.includes(fact))throw Error("Missing "+fact);
 }
});
Deno.test("prayer anchors require confirmed times for clock scheduling",()=>{
 for(const intent of ["coaching","capture"] as const){
 const guide=composeCoachPrompt(intent);
 for(const fact of ["Fajr","Dhuhr","Asr","Maghrib","Isha","Never guess clock times"])if(!guide.includes(fact))throw Error(fact);
 }
});