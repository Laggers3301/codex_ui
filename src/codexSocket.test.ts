import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {CodexSocket} from './codexSocket';
class FakeSocket extends EventTarget {
  static CONNECTING=0;static OPEN=1;static CLOSED=3;static instances:FakeSocket[]=[];
  readyState=0;sent:string[]=[];closed=false;
  constructor(public url:string){super();FakeSocket.instances.push(this);}
  send(text:string){this.sent.push(text);}
  close(){this.closed=true;this.readyState=3;/* emulate a lost close event */}
  open(){this.readyState=1;this.dispatchEvent(new Event('open'));}
  message(data:unknown){this.dispatchEvent(Object.assign(new Event('message'),{data:JSON.stringify(data)}));}
}
beforeEach(()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-10T00:00:00Z'));FakeSocket.instances=[];
  vi.stubGlobal('WebSocket',FakeSocket);
  vi.stubGlobal('window',Object.assign(new EventTarget(),{location:{protocol:'https:',host:'console.test'},setTimeout,clearTimeout,setInterval,clearInterval}));
  vi.stubGlobal('document',Object.assign(new EventTarget(),{visibilityState:'visible'}));
});
afterEach(()=>{vi.clearAllTimers();vi.useRealTimers();vi.unstubAllGlobals();});
const pings=(s:FakeSocket)=>s.sent.filter(t=>JSON.parse(t).type==='transport.ping').length;
describe('transport recovery',()=>{
 it('rebuilds a stuck connecting socket even if closing never emits an event',()=>{
  const c=new CodexSocket();c.connect();vi.advanceTimersByTime(11000);
  expect(FakeSocket.instances).toHaveLength(2);expect(FakeSocket.instances[0].closed).toBe(true);
 });
 it('reconnects a half-open link and never replays business messages',()=>{
  const c=new CodexSocket();c.connect();const first=FakeSocket.instances[0];first.open();
  // Heartbeat ping at 15 s, unanswered for 10 s, reconnect 1 s later.
  c.send({type:'turn.start',prompt:'test'});vi.advanceTimersByTime(25999);
  expect(FakeSocket.instances).toHaveLength(1);vi.advanceTimersByTime(1);
  expect(FakeSocket.instances).toHaveLength(2);expect(first.closed).toBe(true);
  expect(FakeSocket.instances[1].sent).toEqual([]);
 });
 it('keeps a healthy socket alive, filters heartbeat replies and ignores old socket close',()=>{
  const c=new CodexSocket(),messages:unknown[]=[];c.subscribe(m=>messages.push(m));c.connect();const s=FakeSocket.instances[0];s.open();
  for(let i=0;i<10;i++){vi.advanceTimersByTime(5000);s.message({type:'transport.pong',ok:true});}
  expect(FakeSocket.instances).toHaveLength(1);expect(messages).toEqual([]);
  s.message({type:'hello'});expect(messages).toEqual([{type:'hello'}]);
 });
 it('probes on wake and lets stale sockets reconnect',()=>{
  const c=new CodexSocket();c.connect();const s=FakeSocket.instances[0];s.open();window.dispatchEvent(new Event('online'));
  expect(s.sent.map(t=>JSON.parse(t).type)).toEqual(['transport.ping']);
  vi.advanceTimersByTime(11000);expect(FakeSocket.instances).toHaveLength(2);
  s.dispatchEvent(new Event('close'));expect(FakeSocket.instances).toHaveLength(2);
 });
 it('sends one heartbeat per 15 s while visible and none while hidden, then probes on return',()=>{
  const c=new CodexSocket();c.connect();const s=FakeSocket.instances[0];s.open();
  vi.advanceTimersByTime(14999);expect(pings(s)).toBe(0);
  vi.advanceTimersByTime(1);expect(pings(s)).toBe(1);s.message({type:'transport.pong',ok:true});
  (document as unknown as {visibilityState:string}).visibilityState='hidden';
  vi.advanceTimersByTime(120000);expect(pings(s)).toBe(1);expect(FakeSocket.instances).toHaveLength(1);
  (document as unknown as {visibilityState:string}).visibilityState='visible';document.dispatchEvent(new Event('visibilitychange'));
  expect(pings(s)).toBe(2);
 });
 // Suspension: an iPhone home-screen app runs no timers while in the background, so only the clock moves.
 const hide=()=>{(document as unknown as {visibilityState:string}).visibilityState='hidden';document.dispatchEvent(new Event('visibilitychange'));};
 const suspendFor=(ms:number)=>vi.setSystemTime(new Date(Date.now()+ms));
 const show=()=>{(document as unknown as {visibilityState:string}).visibilityState='visible';document.dispatchEvent(new Event('visibilitychange'));};
 it('replaces a dead link about 3 s after the app returns from a long background stay (was 11 s)',()=>{
  const c=new CodexSocket();c.connect();const s=FakeSocket.instances[0];s.open();
  hide();suspendFor(60000);show();expect(pings(s)).toBe(1);
  vi.advanceTimersByTime(2999);expect(FakeSocket.instances).toHaveLength(1);
  // No reconnect backoff: the user is looking at the page.
  vi.advanceTimersByTime(1);expect(s.closed).toBe(true);expect(FakeSocket.instances).toHaveLength(2);
 });
 it('keeps a link that answers the wake probe and keeps the 10 s deadline after a short switch away',()=>{
  const c=new CodexSocket();c.connect();const s=FakeSocket.instances[0];s.open();
  hide();suspendFor(60000);show();vi.advanceTimersByTime(800);s.message({type:'transport.pong',ok:true});
  vi.advanceTimersByTime(5000);expect(FakeSocket.instances).toHaveLength(1);expect(s.closed).toBe(false);
  hide();suspendFor(5000);show();expect(pings(s)).toBe(2);
  vi.advanceTimersByTime(9999);expect(FakeSocket.instances).toHaveLength(1);
  vi.advanceTimersByTime(1);expect(s.closed).toBe(true);
 });
 it('treats a network change as a suspect link and a bfcache restore as a wake',()=>{
  const c=new CodexSocket();c.connect();const s=FakeSocket.instances[0];s.open();
  window.dispatchEvent(new Event('online'));expect(pings(s)).toBe(1);
  vi.advanceTimersByTime(3000);expect(FakeSocket.instances).toHaveLength(2);
  const next=FakeSocket.instances[1];next.open();
  hide();suspendFor(30000);(document as unknown as {visibilityState:string}).visibilityState='visible';window.dispatchEvent(new Event('pageshow'));
  expect(pings(next)).toBe(1);document.dispatchEvent(new Event('visibilitychange'));expect(pings(next)).toBe(1);
  vi.advanceTimersByTime(3000);expect(FakeSocket.instances).toHaveLength(3);
 });
 it('re-asks instead of dropping a link whose last ping was sent just before suspension',()=>{
  const c=new CodexSocket();c.connect();const s=FakeSocket.instances[0];s.open();
  vi.advanceTimersByTime(15000);expect(pings(s)).toBe(1);
  hide();suspendFor(60000);show();
  expect(pings(s)).toBe(2);expect(s.closed).toBe(false);
  vi.advanceTimersByTime(1000);s.message({type:'transport.pong',ok:true});
  vi.advanceTimersByTime(5000);expect(FakeSocket.instances).toHaveLength(1);expect(s.closed).toBe(false);
 });
 it('drops a handshake that was started before the app was suspended',()=>{
  const c=new CodexSocket();c.connect();const s=FakeSocket.instances[0];
  hide();suspendFor(60000);show();
  expect(s.closed).toBe(true);expect(FakeSocket.instances).toHaveLength(2);
 });
 it('times each unanswered ping from when it was sent, not from an earlier answered one',()=>{
  const c=new CodexSocket();c.connect();const s=FakeSocket.instances[0];s.open();
  vi.advanceTimersByTime(15000);s.message({type:'transport.pong',ok:true});
  vi.advanceTimersByTime(5000);window.dispatchEvent(new Event('focus'));expect(pings(s)).toBe(2);
  // The answered 15 s ping's deadline (25 s) must not cut the 20 s wake probe short.
  vi.advanceTimersByTime(9999);expect(s.closed).toBe(false);expect(FakeSocket.instances).toHaveLength(1);
  vi.advanceTimersByTime(1);expect(s.closed).toBe(true);
 });
});
