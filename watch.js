import { watch, lstatSync, readdirSync } from "node:fs"
import { join, basename } from "node:path"
import { discoverBots } from "./inventory.js"
import { LIMITS } from "./config.js"

// Watch parents rather than files: an editor can replace the inode on save.
// Non-recursive by design: never descend into a bot's worktree or dependencies.
export function watchKnowledge(root, scan, { listen=watch, delay=300, retry=15000 }={}) {
  const handles = new Map()
  const dirty = new Set()
  let closed=false, timer, retryTimer, all=false, rebuild=false
  function schedule(agent, topology=false) {
    if (closed) return
    if (agent) dirty.add(agent)
    else all=true
    rebuild ||= topology
    if (!timer) timer=setTimeout(flush,delay)
  }
  function recover() {
    if (closed || retryTimer) return
    console.warn("Observer: knowledge watcher unavailable; retry scheduled")
    retryTimer=setTimeout(()=>{ retryTimer=null; schedule(null,true) },retry)
  }
  function bind() {
    const desired=new Set()
    function add(dir,agent,filter,required=false) {
      let stat
      try { stat=lstatSync(dir) } catch (e) {
        if (required || e.code!=="ENOENT") throw e
        return false
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        if (required) throw Error("unsafe_root")
        return false
      }
      desired.add(dir)
      const old=handles.get(dir)
      if (old?.ino===stat.ino && old.dev===stat.dev) return true
      const handle=listen(dir,{persistent:false},(kind,file)=>{
        if (!file || filter(String(file)) || String(file)===basename(dir))
          schedule(agent,!file || kind==="rename")
      })
      function lost() {
        if (handles.get(dir)?.handle!==handle) return
        handles.delete(dir)
        handle.close()
        recover()
      }
      handle.on("error",lost)
      handle.on("close",lost)
      handles.set(dir,{handle,ino:stat.ino,dev:stat.dev})
      old?.handle.close()
      return true
    }
    add(root,null,name=>name.startsWith("bot-") && name!=="bot-observer",true)
    for (const {id,dir} of discoverBots(root)) {
      if (!add(dir,id,name=>["MEMORY.md","AGENTS.md","archive.md","topics",".agents"].includes(name))) continue
      add(join(dir,"topics"),id,name=>name.endsWith(".md"))
      if (!add(join(dir,".agents"),id,name=>name==="skills")) continue
      const skills=join(dir,".agents","skills")
      const valid=name=>/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)
      if (!add(skills,id,valid)) continue
      const names=readdirSync(skills,{withFileTypes:true}).filter(e=>e.isDirectory() && valid(e.name))
        .map(e=>e.name).sort().slice(0,LIMITS.maxSkills)
      for (const name of names) add(join(skills,name),id,name=>name==="SKILL.md")
    }
    for (const [dir,entry] of handles) if (!desired.has(dir)) {
      handles.delete(dir)
      entry.handle.close()
    }
  }
  function flush() {
    timer=null
    if (closed) return
    try {
      if (rebuild) bind()
      scan(all ? undefined : new Set(dirty))
    } catch { recover() }
    dirty.clear()
    all=rebuild=false
  }
  try { bind() } catch { recover() }
  try { scan() } catch { recover() }
  return {close(){
    closed=true
    clearTimeout(timer)
    clearTimeout(retryTimer)
    for (const {handle} of handles.values()) handle.close()
    handles.clear()
  }}
}