import { describe, expect, it } from "vitest";
import { retrieve } from "./retrieve";

describe("Mew page retrieval", () => {
  it("ranks relevant lines and excludes trash and credential lines", () => {
    const page = { id:"p", lastModified:0, content:"Orchard\n\nOrchard plans\nOrchard password: do not share" };
    const trash = { ...page, id:"t", trashedAt:100,content:"Orchard plans secret draft" };
    expect(retrieve([page,trash], "What did I write about Orchard plans?").map(x=>x.line)).toEqual([3,1]);
    expect(retrieve([page],"unrelated")).toEqual([]);
    expect(retrieve([{...page,content:"new text"}],"Orchard")).toEqual([]);
  });
  it("bounds the result count and respects non-English queries", () => {
    const docs = Array.from({length:6},(_,i)=>({id:String(i),lastModified:0,content:"صلاة الفجر"}));
    expect(retrieve(docs,"الفجر")).toHaveLength(4);
  });
});
