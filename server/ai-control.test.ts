import { describe, expect, it } from "vitest";
import { MemoryStore, PostgresStore, type Store } from "./store";
import { authorizeAttempt, makeCostQuote, withCostConfirmation, type PlannedItem } from "./ai-confirmation";
import { accountAttempt, type AttemptMetadata } from "./ai-accounting";
import { dashboard } from "./ai-dashboard";
import type { BudgetPolicy } from "./ai-budget";
import express from "express";
import request from "supertest";
import { Studio } from "./studio";
import { createAiProvider } from "./ai";
import { env } from "./env";

const limit = { dailyMicros: 400, monthlyMicros: 400 };
const policy: BudgetPolicy = { ...limit, operations:{ drawing:limit,render:limit,spec:limit,research:limit }, prices:[{model:"control-fixture",endpoint:"images.generate",maxRequestMicros:100,source:"synthetic fixture",verifiedAt:"2020-01-01T00:00:00Z",validUntil:"2099-01-01T00:00:00Z"}] };
const meta: AttemptMetadata = {mode:"live",operation:"drawing",model:"control-fixture",endpoint:"images.generate"};
const scope = {build:1,action:"drawings"};
const plan: PlannedItem[] = [{operation:"drawing",model:meta.model,endpoints:[meta.endpoint],count:2}];
async function exercise(a:Store,b:Store) {
  await a.setBudgetPolicy(policy);
  const initial=await a.getAiControl();
  expect(initial.suspended).toBe(false);
  const old=await makeCostQuote(a,"live",scope,plan);
  const active=await makeCostQuote(a,"live",scope,plan);
  let dispatches=0;
  const call=async()=>accountAttempt(a,meta,async()=>++dispatches,authorizeAttempt(meta));
  await withCostConfirmation(a,"live",active.id,scope,async()=>{
    await call();
    const results=await Promise.allSettled([a,b].map(s=>s.changeAiControl(true,initial.revision,"synthetic emergency")));
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    expect((await b.getAiControl()).suspended).toBe(true);
    await expect(call()).rejects.toMatchObject({code:"AI_BUDGET_SUSPENDED"});
    await expect(makeCostQuote(b,"live",scope,plan)).rejects.toMatchObject({code:"AI_BUDGET_SUSPENDED"});
    await expect(accountAttempt(b,meta,async()=>++dispatches)).rejects.toMatchObject({code:"AI_BUDGET_SUSPENDED"});
    await expect(b.changeAiControl(false,initial.revision,"stale recovery")).rejects.toThrow();
    await b.changeAiControl(false,initial.revision+1,"explicit recovery");
    await expect(call()).rejects.toMatchObject({code:"AI_CONFIRMATION_REQUIRED"});
  }).catch(e=>{throw e});
  expect(dispatches).toBe(1);
  await expect(withCostConfirmation(b,"live",old.id,scope,call)).rejects.toMatchObject({code:"AI_CONFIRMATION_REQUIRED"});
  const fresh=await makeCostQuote(b,"live",scope,plan);
  await withCostConfirmation(b,"live",fresh.id,scope,async()=>{await call();await call();});
  const report=await dashboard(b,"live");
  expect(report.daily).toMatchObject({knownExposureMicros:300,remainingMicros:100,percent:75,warning:"warning"});
  expect(report.operations.drawing.daily.knownExposureMicros).toBe(300);
  expect(report.confirmedChargesUsd).toBeNull();
  expect(report.events.slice(0,2).map(e=>e.suspended)).toEqual([false,true]);
  expect(dispatches).toBe(3);
}
describe("emergency AI control",()=>{
  it("suspends admissions, invalidates old quotes and records recovery",async()=>{
    const a=new MemoryStore();await exercise(a,a);
  });
  it("requires explicit revision-checked API confirmation",async()=>{
    const store=new MemoryStore();
    const original=env.aiMode;env.aiMode="mock";
    try{
      const app=express().use("/api",apiRouterFor(store));
      const body={suspended:true,expectedRevision:0,reason:"test",confirm:true};
      expect((await request(app).post("/api/usage/control").send(body)).status).toBe(403);
      expect((await request(app).post("/api/usage/control").set("X-AI-Control","confirmed").send(body)).status).toBe(200);
      expect((await request(app).post("/api/usage/control").set("X-AI-Control","confirmed").send({...body,suspended:false})).status).toBe(409);
      expect((await request(app).get("/api/usage/dashboard")).body.control.suspended).toBe(true);
    }finally{env.aiMode=original;}
  });
  it.skipIf(!process.env.KONCEPT_CONTROL_TEST_DATABASE_URL)("enforces persistent emergency control across PostgreSQL connections",async()=>{
    const url=new URL(process.env.KONCEPT_CONTROL_TEST_DATABASE_URL!);
    if(url.protocol!=="postgresql:"||!["localhost","127.0.0.1"].includes(url.hostname)||url.pathname!=="/koncept_control_test"||url.username!=="koncept_test"||url.search||url.hash)throw new Error("Isolated local database required");
    const a=new PostgresStore(url.toString()),b=new PostgresStore(url.toString());
    try{await Promise.all([a.init(),b.init()]);await exercise(a,b);}
    finally{await Promise.all([a.close(),b.close()]);}
  },30000);
});
import { apiRouter } from "./routes";
function apiRouterFor(store:Store){return apiRouter(new Studio(store,createAiProvider(store)));}
