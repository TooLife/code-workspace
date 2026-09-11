import type { FastifyInstance } from "fastify";
import type { WorkbenchContextManager } from "./context.ts";
import { previewPlan, applyPlan } from "./release-planning.ts";
export function registerVersionSplitting(app:FastifyInstance,contexts:WorkbenchContextManager){
  for(const action of ["split-preview","split"] as const)app.post("/api/versions/:id/"+action,async(request,reply)=>{
    try{const db=contexts.forWrite().db,body={...(request.body as any),operation:"split" as const,id:(request.params as {id:string}).id};return action==="split-preview"?previewPlan(db,body):applyPlan(db,body);}
    catch(error){return reply.code(409).send({error:error instanceof Error?error.message:"无法拆分批次"});}
  });
}
