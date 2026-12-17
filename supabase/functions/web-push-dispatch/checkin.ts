export function checkinPayload(job:{ownerId:string;blockId:string;date:string;tag:string}){
 return {
 title:"Mew",
 body:"How did that block go? If you’re stuck, let’s pick one small next step.",
 ownerId:job.ownerId,blockId:job.blockId,date:job.date,tag:"mew-"+job.tag,
 };
}