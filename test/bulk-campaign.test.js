import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import express from "express";
import pg from "pg";
import { ensureSchema } from "../db.js";
import { ensureOperationsSchema, OperationsStore } from "../operations-store.js";
import { operationsRouter, startOperationsWorker } from "../operations-routes.js";

const connection = process.env.MEK_TEST_DATABASE_URL;
const phone = n => "120255501" + String(n).padStart(2,"0");

test("campanha em massa usa prévia, consentimento e a fila oficial existente", {
  skip: !connection && "MEK_TEST_DATABASE_URL não definida", timeout: 20000,
}, async t => {
  const schema = "bulk_test_" + randomUUID().replaceAll("-","");
  const scoped = new URL(connection);
  scoped.searchParams.set("options","-c search_path=" + schema);
  const admin = new pg.Pool({connectionString:connection});
  const pool = new pg.Pool({connectionString:scoped.href});
  let listener;
  let worker;
  t.after(async () => {
    clearInterval(worker);
    if (listener) await new Promise(resolve => listener.close(resolve));
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await ensureSchema(pool);
  await pool.query("INSERT INTO mek_accounts(id,name,session_id,lock_key) VALUES ('second','Envio B','session-b','lock-b')");
  await ensureOperationsSchema(pool);
  const main = new OperationsStore(pool);
  const second = new OperationsStore(pool,{accountId:"second"});
  const submissions = [];
  const rejected = new Set();
  const provider = label => ({
    getChannelStatus: () => ({whatsappBusiness:{status:label === "B" ? "CONFIGURED" : "PENDING"}}),
    approvedTemplate: async ({templateName,language},options) => {
      assert.equal(options.bulk,true);
      return {templateName,language,category:"MARKETING",bodyParameterCount:1,headerMediaType:"IMAGE"};
    },
    sendWhatsAppTemplate: async job => {
      submissions.push({label,...job});
      if (rejected.has(job.phone)) throw Object.assign(new Error("rejeição simulada"),{uncertain:false});
      return {messageId:"sandbox:" + job.reference};
    },
  });
  const owner = {id:"primary",name:"Operação",operationsStore:main,meta:provider("A")};
  const sender = {id:"second",name:"Envio B",operationsStore:second,meta:provider("B")};
  const app = express();
  app.use(express.json(),operationsRouter({
    requireAdmin: (_req,_res,next) => next(),ready: () => true,
    resolveAccount: () => owner,listAccounts: () => [owner,sender],
  }));
  listener = await new Promise(resolve => {
    const server = app.listen(0,"127.0.0.1",() => resolve(server));
  });
  const request = async (path,body,status) => {
    const res = await fetch(`http://127.0.0.1:${listener.address().port}/campaigns${path}`,body === undefined
      ? undefined : {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    const result = await res.json();
    assert.equal(res.status,status ?? (body === undefined ? 200 : 201),JSON.stringify(result));
    return result;
  };
  for (const n of [1,2,3,4,5,6]) {
    await main.saveLead({phone:phone(n),name:"Contato " + n,stage:"NEW",
      marketingOptIn:n !== 5,consentSource:n === 5 ? null : "Cadastro de teste"});
  }
  const optOut = n => second.recordInboundLead({
    phone:phone(n),occurredAt:new Date(),messageId:"optout:" + n,optOut:true,
  });
  await optOut(4);

  const {accounts} = await request("/bulk-options");
  assert.deepEqual(accounts.map(({id,configured}) => [id,configured]),[["primary",false],["second",true]]);
  const {campaign} = await request("",{
    mode:"BULK",name:"Ensaio",audience:"OPTED_IN",senderAccountId:"AUTO",templateName:"campanha",language:"pt_BR",
    filters:{phones:[phone(1),phone(1),phone(2),phone(4),phone(5),phone(6),"inválido"]},
    variables:["{{nome}}"],media:{id:"12345678",type:"image"},
  });
  const path = "/" + campaign.id;
  const details = () => request(path);
  const {preview} = await details();
  assert.deepEqual([preview.found,preview.duplicates,preview.optOut,preview.invalid,preview.ineligible,preview.eligible],
    [7,1,1,1,1,3]);
  await request(path + "/start",{},400);
  await request(path + "/start",{previewDigest:"0".repeat(64)},409);
  const testJob = (await request(path + "/test",{phone:"+" + phone(3)},202)).job;
  assert.equal((await request(path + "/test",{phone:"+" + phone(3)},202)).job.id,testJob.id);
  await request(path + "/test",{phone:"+" + phone(4)},409);

  const readyWorker = () => pool.query("UPDATE mek_ops_worker SET next_send_at=now()");
  let enabled = true;
  worker = startOperationsWorker({
    store:main,meta:owner.meta,ready:() => enabled,listAccounts:() => [owner,sender],
  });
  async function waitFor(predicate) {
    for (let attempt=0; attempt<60; attempt++) {
      const value = await predicate();
      if (value) return value;
      await sleep(100);
    }
    assert.fail("O worker não atingiu o estado esperado");
  }
  await waitFor(async () => (await details()).jobs.some(job => job.isTest && job.status === "SUBMITTED"));
  const scheduledAt = new Date(Date.now()+3600000).toISOString();
  await request(path + "/start",{previewDigest:preview.digest,scheduledAt},200);
  await request(path + "/start",{previewDigest:preview.digest,scheduledAt},200);
  assert.equal((await details()).campaign.counts.PENDING,3);
  await readyWorker();
  assert.equal(await main.claimJob(),null);
  await request(path + "/pause",{},200);
  await pool.query("UPDATE mek_ops_jobs SET available_at=now() WHERE campaign_id=$1 AND NOT is_test",[campaign.id]);
  assert.equal(await main.claimJob(),null);
  await optOut(2);
  rejected.add(phone(1));
  await request(path + "/start",{},200);
  await waitFor(async () => (await details()).campaign.counts.FAILED === 1);
  enabled = false;
  assert.equal((await details()).campaign.counts.OPT_OUT,1);
  rejected.clear();
  assert.equal((await request(path + "/retry",{},200)).retried,1);
  assert.equal((await request(path + "/retry",{},200)).retried,0);
  await pool.query("UPDATE mek_ops_jobs SET available_at=now()-interval '1 hour' WHERE campaign_id=$1 AND phone=$2",
    [campaign.id,phone(1)]);
  await readyWorker();
  enabled = true;
  await waitFor(async () => (await details()).campaign.counts.SUBMITTED === 1);
  enabled = false;
  await request(path + "/cancel",{},200);
  const {jobs, campaign:report} = await details();
  assert.equal(report.status,"CANCELLED");
  assert.deepEqual(report.counts,{SUBMITTED:1,CANCELLED:1,OPT_OUT:1});
  assert.equal(report.audienceReport.eligible,3);
  assert.equal(jobs.find(job => job.status === "SUBMITTED" && !job.isTest).senderAccountId,"second");
  assert.deepEqual(submissions.map(job => job.phone),[phone(3),phone(1),phone(1)]);
  assert.equal(submissions[1].reference,submissions[2].reference);
  assert.ok(submissions.every(job => job.label === "B"));
  assert.equal(submissions[2].components.find(item => item.type === "body").parameters[0].text,"Contato 1");
  await second.recordReceipt({messageId:"sandbox:" + submissions[2].reference,reference:submissions[2].reference,status:"DELIVERED"});
  assert.equal((await details()).campaign.counts.DELIVERED,1);
});
