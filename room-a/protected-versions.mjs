import {existsSync,lstatSync,realpathSync,readdirSync,readFileSync} from 'node:fs'
import {join} from 'node:path'

// Reclaim must include the durable C2 journal, not only the currently loaded UI state.
export function protectedVersions(catalog,surfaces,history){
  const ids=new Set()
  const collect=value=>{
    if(typeof value==='string')for(const match of value.matchAll(/\b[a-f0-9]{64}\b/g))ids.add(match[0])
    else if(value&&typeof value==='object')for(const item of Object.values(value))collect(item)
  }
  collect(catalog.db)
  collect(surfaces.latest)
  for(const surface of surfaces.pool.values())collect({id:surface.id,key:surface.key})
  for(const key of catalog.documents.keys())collect(catalog.documents.get(key))
  const c2Root=join(history.folder,'c2')
  if(existsSync(c2Root))for(const name of readdirSync(c2Root)){
    const path=join(c2Root,name)
    if(!/^(web|p-[a-f0-9-]{36}|d-web-[a-f0-9-]{36})$/.test(name)||!lstatSync(path).isDirectory()||realpathSync(path)!==path)continue
    for(const file of ['journal.json','baseline.json']){
      const entry=join(path,file)
      if(existsSync(entry)&&lstatSync(entry).isFile()&&realpathSync(entry)===entry)collect(JSON.parse(readFileSync(entry,'utf8')))
    }
  }
  return ids
}
