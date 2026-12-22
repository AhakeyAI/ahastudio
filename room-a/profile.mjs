import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

export function profile(name) {
  const path = process.env.ROOM_TEST==='1'?resolve(process.env.ROOM_QA_DIR,'qa-profile',name):resolve(import.meta.dirname,'../.room-a/local',name)
  mkdirSync(path, { recursive: true })
  app.setPath('userData', path)
  app.setPath('sessionData', path)
  app.name = 'Aha 产品讨论室'
}
