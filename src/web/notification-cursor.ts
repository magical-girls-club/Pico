export interface NotificationCursor { journalId:string; sequence:string; }
export type SyncFrame =
 | {kind:'ready';through:NotificationCursor}
 | {kind:'watermark';through:NotificationCursor}
 | {kind:'resync_required';reasonCode:string}
 | {kind:'event';notification:{eventId:string;cursor:NotificationCursor;contract:unknown;owner:unknown;entityRevision:string;change:unknown}};
export type CursorDecision={kind:'advance';cursor:NotificationCursor}|{kind:'apply';cursor:NotificationCursor;change:unknown;eventId:string}|{kind:'resync';reason:string}|{kind:'ignore'};
function sequence(value:string):bigint|null { return /^(0|[1-9][0-9]*)$/.test(value)?BigInt(value):null; }
export function decideSyncFrame(current:NotificationCursor|null,frame:SyncFrame):CursorDecision {
 if(frame.kind==='resync_required') return {kind:'resync',reason:frame.reasonCode};
 const next=frame.kind==='event'?frame.notification.cursor:frame.through;
 const before=sequence(current?.sequence??'0'), after=sequence(next.sequence);
 if(!current||current.journalId!==next.journalId||before===null||after===null||after<before) return {kind:'resync',reason:'cursor_mismatch'};
 if(frame.kind==='ready'||frame.kind==='watermark') return {kind:'advance',cursor:next};
 if(after===before) return {kind:'ignore'};
 if(after!==before+1n) return {kind:'resync',reason:'sequence_gap'};
 return {kind:'apply',cursor:next,change:frame.notification.change,eventId:frame.notification.eventId};
}
export function isUtf16Boundary(text:string,offset:number):boolean {
 if(!Number.isSafeInteger(offset)||offset<0||offset>text.length)return false;
 if(offset===0||offset===text.length)return true;
 const previous=text.charCodeAt(offset-1),next=text.charCodeAt(offset);
 return !(previous>=0xd800&&previous<=0xdbff&&next>=0xdc00&&next<=0xdfff);
}

export function safeUtf16ChunkBoundary(previous:string,next:string):boolean {
 if(next.length===0)return true;
 const left=previous.length?previous.charCodeAt(previous.length-1):-1,right=next.charCodeAt(0);
 return !(left>=0xd800&&left<=0xdbff)&&!(right>=0xdc00&&right<=0xdfff);
}
