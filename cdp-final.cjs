const http = require("node:http");
const path = require("node:path");
const cdpPort = Number(process.env.NETCATTY_CDP_PORT || 9333);
function getJson(url) { return new Promise((resolve, reject) => { http.get(url, (res) => { let body = ""; res.on("data", (c) => body += c); res.on("end", () => resolve(JSON.parse(body))); }).on("error", reject); }); }
class Cdp { constructor(url){this.url=url;this.id=0;this.pending=new Map();} async connect(){this.ws=new WebSocket(this.url);await new Promise((r,j)=>{this.ws.addEventListener("open",r,{once:true});this.ws.addEventListener("error",j,{once:true});});this.ws.addEventListener("message",(e)=>{const m=JSON.parse(e.data);const p=this.pending.get(m.id);if(!p)return;this.pending.delete(m.id);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);});} send(method,params={}){const id=++this.id;this.ws.send(JSON.stringify({id,method,params}));return new Promise((r,j)=>this.pending.set(id,{resolve:r,reject:j}));} async evaluate(expression, awaitPromise = true){const r=await this.send("Runtime.evaluate",{expression,awaitPromise,returnByValue:true,userGesture:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||JSON.stringify(r.exceptionDetails));return r.result?.value;} close(){this.ws.close();} }
(async()=>{
const targets=await getJson(`http://127.0.0.1:${cdpPort}/json`);const t=targets.find(e=>e.type==='page'&&!e.url.includes('#/tray'));const c=new Cdp(t.webSocketDebuggerUrl);await c.connect();await c.send('Runtime.enable');
const archive = process.env.NETCATTY_PLUGIN_ARCHIVE || path.join(__dirname, "com.linyin.ensp-pro-0.1.2.ncpkg");
console.log('install', (await c.evaluate(`window.netcatty.installPluginPackage(${JSON.stringify(archive)},{enable:true})`)).activeVersion);
await new Promise(r=>setTimeout(r,1000));
console.log('probe', await c.evaluate(`window.netcatty.invokePluginExtensionProvider({providerId:"com.linyin.ensp-pro.connection",kind:"connection",operation:"probe",payload:{configuration:{host:"192.168.2.136",port:8443}}})`));
const result = await c.evaluate(`
(async () => {
  window.__enspOut = [];
  window.__enspExit = null;
  window.__enspReady = false;
  const sessionId = "ensp-final-" + Date.now();
  window.__enspSession = sessionId;
  const offData = window.netcatty.onSessionData(sessionId, (data, meta) => {
    window.__enspOut.push(data);
    if (meta?.pluginConnectionReady) window.__enspReady = true;
  });
  const offExit = window.netcatty.onSessionExit(sessionId, (payload) => { window.__enspExit = payload; });
  window.__enspOff = () => { offData?.(); offExit?.(); };
  try {
    const value = await window.netcatty.startPluginConnection({
      requestId: "req-" + Date.now(),
      sessionId,
      providerId: "com.linyin.ensp-pro.connection",
      protocol: "plugin:com.linyin.ensp-pro.connection",
      hostLabel: "eNSP AR-2",
      configuration: { host: "192.168.2.136", port: 8443, sandboxId: 1, nodeId: 3, sandboxName: "OSPF基础1-实验", deviceName: "AR-2" },
      columns: 120, rows: 40, deadlineMs: 30000
    });
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: String(error?.stack || error) };
  }
})()
`);
console.log('start', result);
await new Promise(r=>setTimeout(r,5000));
console.log('ready', await c.evaluate('window.__enspReady'));
console.log('out', await c.evaluate("window.__enspOut.join('').slice(-1200)"));
console.log('exit', await c.evaluate('window.__enspExit'));
console.log('close', await c.evaluate(`window.netcatty.controlPluginConnection(window.__enspSession,'close')`));
await c.evaluate('window.__enspOff()');
c.close();
})().catch(e=>{console.error(e);process.exit(1)});

