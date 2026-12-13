import {AudioCodeError} from '../units.js';
import {validateMixState,validateRemovedMixTargets,type MixAdjustment,type NativeMixState,type RemovedMixTarget} from './mix.js';

export interface MixMemoryRecord {
  readonly projectHash:string;
  readonly state:NativeMixState;
  readonly removedMixTargets:readonly RemovedMixTarget[];
}
/** Small session-only records. Never retains IR, assets, PCM or a native owner. */
export interface ProjectMixMemory {
  read():MixMemoryRecord|null;
  admit(adjustments:readonly MixAdjustment[]):void;
  accept(projectHash:string,state:NativeMixState,removed:readonly RemovedMixTarget[],clearNotices?:boolean):void;
}
export class MixMemoryBank {
  readonly #records=new Map<string,MixMemoryRecord>();
  get hasExperiments():boolean {return [...this.#records.values()].some(record=>record.state.adjustments.length>0);}
  get size():number {return this.#records.size;}
  retainProjects(ids:ReadonlySet<string>):void {for(const id of this.#records.keys())if(!ids.has(id))this.#records.delete(id);}
  project(id:string):ProjectMixMemory {
    const admit=(adjustments:readonly MixAdjustment[])=>{
      if(!this.#records.has(id)&&this.#records.size>=512)throw new AudioCodeError('RESOURCE_LIMIT','listener mix memory supports at most 512 project records');
      if(adjustments.some(item=>item.trimDb!==0||item.mute||item.solo)&&!this.#records.get(id)?.state.adjustments.length
        &&[...this.#records.values()].filter(record=>record.state.adjustments.length>0).length>=64)throw new AudioCodeError('RESOURCE_LIMIT','reset an experiment before adjusting more than 64 projects');
    };
    return {read:()=>this.#records.get(id)??null,admit,accept:(projectHash,state,removed,clearNotices=false)=>{
      const snapshot=validateMixState(state),notices=validateRemovedMixTargets(removed);admit(snapshot.adjustments);
      const previous=this.#records.get(id);
      this.#records.set(id,Object.freeze({projectHash,state:snapshot,removedMixTargets:notices.length||clearNotices?notices:previous?.removedMixTargets??Object.freeze([])}));
    }};
  }
}
