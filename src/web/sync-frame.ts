import type { NotificationCursor, SyncFrame } from './notification-cursor.js';
const object=(v:unknown):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const validCursor=(v:unknown):v is NotificationCursor=>object(v)&&typeof v.journalId==='string'&&v.journalId.length>0&&typeof v.sequence==='string'&&/^(0|[1-9][0-9]*)$/.test(v.sequence);
export function decodeSyncFrame(value:unknown):SyncFrame|null {
 if(!object(value))return null;
 if(value.kind==='resync_required'&&typeof value.reasonCode==='string')return value as SyncFrame;
 if((value.kind==='ready'||value.kind==='watermark')&&validCursor(value.through))return value as SyncFrame;
 if(value.kind==='event'&&object(value.notification)&&typeof value.notification.eventId==='string'&&value.notification.eventId.length>0&&value.notification.contract.name==='pico.web.notifications'&&value.notification.contract.major===1&&validCursor(value.notification.cursor)&&object(value.notification.contract)&&object(value.notification.owner)&&typeof value.notification.entityRevision==='string'&&'change' in value.notification)return value as SyncFrame;
 return null;
}
export function unwrapNotificationChange(value:unknown):Record<string,any>|null {
 if(!object(value)||typeof value.type!=='string')return null;
 return value;
}
