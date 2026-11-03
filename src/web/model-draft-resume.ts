import { isUtf16Boundary } from './notification-cursor.js';
export interface ModelTextChunk { start:string; end:string; text:string; digest:{algorithm:'sha256';value:string}; invocationId?:string; attemptId?:string; streamId?:string; unit?:'utf16'; }
export type ModelDraftReply={kind:'chunks';invocationId?:string;attemptId?:string;streamId:string;unit:'utf16';chunks:ModelTextChunk[];nextOffset:string;complete:boolean}|{kind:'gap';streamId:string;unit:'utf16';availableFrom:string;availableEnd:string}|{kind:'unavailable';reasonCode:string};
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const counter=(v:unknown):v is string=>typeof v==='string'&&/^(0|[1-9][0-9]*)$/.test(v);
export function decodeModelDraftReply(value:unknown):ModelDraftReply|null {
 if(!object(value))return null;
 if(value.kind==='unavailable'&&typeof value.reasonCode==='string')return value as ModelDraftReply;
 if(value.unit!=='utf16'||typeof value.streamId!=='string'||!value.streamId)return null;
 if(value.kind==='gap'&&counter(value.availableFrom)&&counter(value.availableEnd))return value as ModelDraftReply;
 if(value.kind==='chunks'&&(value.invocationId===undefined||typeof value.invocationId==='string')&&(value.attemptId===undefined||typeof value.attemptId==='string')&&Array.isArray(value.chunks)&&counter(value.nextOffset)&&typeof value.complete==='boolean'&&value.chunks.every((c)=>object(c)&&counter(c.start)&&counter(c.end)&&typeof c.text==='string'&&(c.unit===undefined||c.unit==='utf16')&&(c.streamId===undefined||c.streamId===value.streamId)&&(c.invocationId===undefined||typeof c.invocationId==='string')&&(c.attemptId===undefined||typeof c.attemptId==='string')&&object(c.digest)&&c.digest.algorithm==='sha256'&&typeof c.digest.value==='string'))return value as ModelDraftReply;
 return null;
}
export async function verifyModelTextChunk(chunk:ModelTextChunk):Promise<boolean> {
 const start=Number(chunk.start),end=Number(chunk.end);
 if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>=end||end-start!==chunk.text.length)return false;
 const bytes=new TextEncoder().encode(chunk.text);
 const result=await crypto.subtle.digest('SHA-256',bytes);
 const hex=Array.from(new Uint8Array(result),byte=>byte.toString(16).padStart(2,'0')).join('');
 return chunk.digest.algorithm==='sha256'&&chunk.digest.value.toLowerCase()===hex;
}
export function validResumeOffset(text:string,offset:number):boolean { return isUtf16Boundary(text,offset); }

export function isWellFormedUnicode(text:string):boolean {
 for(let i=0;i<text.length;i++){const unit=text.charCodeAt(i);if(unit>=0xd800&&unit<=0xdbff){const next=text.charCodeAt(i+1);if(!(next>=0xdc00&&next<=0xdfff))return false;i++;}else if(unit>=0xdc00&&unit<=0xdfff)return false;}return true;
}
