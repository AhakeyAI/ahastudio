import { projectContext } from './sources.mjs'
import { SourceContextManager as Manager } from '../dist-electron/product-room/source-context.js'

// The standalone fixtures have no active surface. Production provides its index and build.
export class SourceContextManager extends Manager {
  constructor(index={projectContext},buildId) { super(index,buildId) }
}
export const defaultManager=new SourceContextManager()
