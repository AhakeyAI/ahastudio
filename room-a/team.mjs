import { Team as RoomTeam } from '../dist-electron/product-room/team-runtime.js'
import { RoomAgent } from './agent.mjs'

// Supply the pilot adapter without importing the desktop shell into the domain.
export class Team extends RoomTeam {
  constructor(options){
    super({...options,createRunner:()=>new RoomAgent(options.agent.folder,options.launch)})
  }
}
