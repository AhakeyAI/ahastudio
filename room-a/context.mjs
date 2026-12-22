import { defaultManager } from './source-context.mjs'
import { plan as planTurn } from '../dist-electron/product-room/context.js'
export { briefing, specs } from '../dist-electron/product-room/context.js'

export function plan(room,focus,question,replyTo,enabled=true,manager=defaultManager) {
  return planTurn(room,focus,question,replyTo,enabled,manager)
}
