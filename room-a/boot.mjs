import { mountRoom } from './host.mjs'
await mountRoom()

await import('../dist-electron/main.js')
