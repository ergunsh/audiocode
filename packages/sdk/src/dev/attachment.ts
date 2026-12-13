import {randomBytes} from 'node:crypto';
import {AudioCodeError} from '../units.js';
export const ATTACHMENT_TTL_MS=60_000;
export const MAX_ATTACHMENTS=16;
/** Local coordinator capabilities; never serialize this store or its credentials. */
export class AttachmentCapabilities {
  readonly initial=randomBytes(32).toString('base64url');
  private initialAvailable=true;
  private readonly pending=new Map<string,{selected:string|null;expiresAt:number}>();
  constructor(private readonly initialSelected:string|null,private readonly now:()=>number=Date.now){}
  issue(selected:string|null):{capability:string;expiresAt:number}{
    for(const [key,value]of this.pending)if(value.expiresAt<=this.now())this.pending.delete(key);
    if(this.pending.size>=MAX_ATTACHMENTS)throw new AudioCodeError('RESOURCE_LIMIT','at most 16 unconsumed attachments; consume one or wait 60 seconds');
    const capability=randomBytes(32).toString('base64url'),expiresAt=this.now()+ATTACHMENT_TTL_MS;
    this.pending.set(capability,{selected,expiresAt});return {capability,expiresAt};
  }
  consume(capability:unknown):string|null{
    if(typeof capability==='string'&&capability===this.initial&&this.initialAvailable){this.initialAvailable=false;return this.initialSelected;}
    if(typeof capability==='string'){
      const value=this.pending.get(capability);this.pending.delete(capability);
      if(value&&value.expiresAt>this.now())return value.selected;
    }
    throw new AudioCodeError('INVALID_CAPABILITY','invalid, expired or consumed bootstrap capability');
  }
}
