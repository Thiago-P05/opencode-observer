import { DatabaseSync } from "node:sqlite"
import { identify } from "./store.js"
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import plugin, { capture } from "./index.js"
import { openStore } from "./store.js"
import { handler } from "./api.js"

test("registers v2 hooks",async () => {
  const names = []
  const target = {hook:async name => names.push(name)}
  await plugin.setup({session:target,tool:target})
  assert.deepEqual(names,["prompt","execute.after"])
})
test("deduplicates retries, ignores observer, stores no content, survives restart",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"observer-"))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const event={sessionID:"ses_abc",messageID:"msg_0",prompt:{text:"PRIVATE"},input:"PRIVATE"}
  for(let i=0;i<10;i++) await capture(dir,{...event,messageID:"msg_"+i},"prompt")
  await capture(dir,{...event,id:"a"},"error")
  await capture(dir,{...event,id:"b",agent:"observer"},"completed")
  await capture(dir,{...event,id:"c"},"completed")
  const folder=join(dir,"inbox")
  for(const file of readdirSync(folder)) assert(!readFileSync(join(folder,file),"utf8").includes("PRIVATE"))
  let db=openStore(dir)
  db.collect()
  db.close()
  await capture(dir,event,"prompt")
  db=openStore(dir)
  try {
    db.collect()
    const {sessions,pending}=db.activity()
    assert.equal(pending,1)
    assert.equal(sessions.length,1)
    assert.deepEqual([sessions[0].messages,sessions[0].tools,sessions[0].errors],[10,2,1])
  } finally {db.close()}
})
test("read only, requires bearer",()=>{
  const token="x".repeat(40)
  assert.throws(()=>handler({},undefined))
  const serve=handler({activity:()=>({sessions:[],pending:0})},token)
  function request(authorization,method="GET"){
    const res={setHeader(){},writeHead(code){this.code=code;return this},end(body){this.body=body}}
    serve({headers:{authorization},method,url:"/v1/activity"},res)
    return res
  }
  assert.equal(request().code,401)
  assert.equal(request("Bearer "+"z".repeat(40)).code,401)
  assert.equal(request("Bearer "+token,"POST").code,404)
  assert.equal(request("Bearer "+token).body,'{"sessions":[],"pending":0}')
})

test("loopback HTTP: activity matches dashboard contract",async t=>{
  const {createServer}=await import("node:http")
  const dir=mkdtempSync(join(tmpdir(),"observer-http-"))
  const db=openStore(dir)
  const token="t".repeat(40)
  const server=createServer(handler(db,token))
  t.after(()=>{server.close();db.close();rmSync(dir,{recursive:true,force:true})})
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve))
  const url="http://127.0.0.1:"+server.address().port+"/v1/activity"
  assert.equal((await fetch(url)).status,401)
  await capture(dir,{sessionID:"ses_example",messageID:"msg_one"},"prompt")
  db.collect()
  const response=await fetch(url,{headers:{Authorization:"Bearer "+token}})
  assert.equal(response.status,200)
  const data=await response.json()
  assert.equal(data.pending,0)
  assert.equal(typeof data.sessions[0].updatedAt,"number")
  assert.deepEqual({...data.sessions[0],updatedAt:0},{id:"ses_example",messages:1,tools:0,errors:0,updatedAt:0})
})

test("excludes Observer prompts and tools by session and by active agent", async t => {
  const dir = mkdtempSync(join(tmpdir(),"observer-filter-"))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const sessions = {get: async ({sessionID}) => ({agent:sessionID.slice(4)})}
  const db = openStore(dir)
  try {
    for (const owner of ["observer","bot-observer","builder"]) {
      const e = {sessionID:"ses_"+owner,messageID:"msg_1"}
      await capture(dir,e,"prompt",sessions)
      await capture(dir,{...e,id:"a",agent:"builder"},"completed",sessions)
      await capture(dir,{...e,id:"b",agent:"bot-observer"},"error",sessions)
      await capture(dir,{...e,messageID:"msg_2",metadata:{observer:true}},"prompt",sessions)
    }
    await assert.rejects(capture(dir,{sessionID:"ses_other",messageID:"msg_1"},"prompt",
      {get:async()=>{throw new Error("unavailable")}}))
    db.collect()
    const {sessions:rows}=db.activity()
    assert.deepEqual(rows.map(r=>[r.id,r.messages,r.tools,r.errors]),[["ses_builder",1,1,0]])
  } finally {db.close()}
})

test("joins only visible session labels and tolerates missing source", () => {
  const dir = mkdtempSync(join(tmpdir(),"observer-meta-"))
  try {
    const path = join(dir,"source.db")
    const rows = [{id:"a"},{id:"b"},{id:"c"}]
    assert.deepEqual(identify(rows,path),rows)
    const db = new DatabaseSync(path)
    db.exec(`CREATE TABLE project(id,name); INSERT INTO project VALUES(1,'Ventas');
      CREATE TABLE session_v2(id,agent,title,project_id,time_archived,metadata);
      INSERT INTO session_v2 VALUES('a','bot-pedro','Informe',1,NULL,'private'),
      ('b','bot-carlos','Bearer private',1,NULL,'private'),('c','other','hidden',1,1,'private');`)
    db.close()
    assert.deepEqual(identify(rows,path),[
      {id:"a",agent:"bot-pedro",conversation:"Informe",project:"Ventas"},
      {id:"b",agent:"bot-carlos",conversation:"",project:"Ventas"},{id:"c"}])
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
