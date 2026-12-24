// Real Chrome UI regression against disposable SQLite + isolated web server.
// No existing QuestBoard data, browser profile, or managed MCP is touched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuestBoardHttpServer } from "../dist/src/server/http-api.js";
import { QuestBoardService } from "../dist/src/application/quest-board-service.js";
import { SqliteQuestBoardRepository } from "../dist/src/storage/sqlite/sqlite-quest-board-repository.js";
import { createQuestBoardMcpHandler } from "../dist/src/adapters/mcp/mcp-server.js";
import { flowLayoutScene } from "../dist/src/application/flow-visual-layout.js";
import { withMeasuredFlowGeometry } from "../dist/src/application/flow-visual-layout.js";
import { measureFlowView } from "../dist/src/adapters/mcp/flow-capture.js";
import { renderFlowSvg } from "../dist/src/adapters/mcp/flow-svg-render.js";
import { renderFlowPng } from "../dist/src/adapters/mcp/flow-png-render.js";
import { executeQuestBoardAgentTool } from "../dist/src/adapters/agent-tools.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
class CDP {
  constructor(ws) {
    this.ws = ws; this.seq = 0; this.pending = new Map();
    ws.addEventListener("message", event => {
      const msg = JSON.parse(event.data);
      const callback = this.pending.get(msg.id);
      if (!callback) return;
      this.pending.delete(msg.id);
      if (msg.error) callback.reject(new Error(JSON.stringify(msg.error)));
      else callback.resolve(msg.result);
    });
  }
  call(method, params={}) {
    const id=++this.seq;
    return new Promise((resolve,reject)=>{
      this.pending.set(id,{resolve,reject});
      this.ws.send(JSON.stringify({id,method,params}));
    });
  }
  async eval(code) {
    const result=await this.call("Runtime.evaluate",{expression:code,awaitPromise:true,returnByValue:true});
    if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
    return result.result?.value;
  }
  async wait(code,label) {
    for(let i=0;i<170;i++) {
      if(await this.eval(code).catch(()=>false))return;
      await sleep(75);
    }
    throw Error("Chrome Flow test timeout: "+label);
  }
  mouse(type,x,y,buttons=0) {
    return this.call("Input.dispatchMouseEvent",{type,x,y,button:type==="mouseMoved"?"none":"left",buttons,clickCount:type==="mouseMoved"?0:1});
  }
  async click(selector) {
    const xy=await this.eval("(()=>{const e=document.querySelector("+JSON.stringify(selector)+");if(!e)throw Error('Missing '+"
      +JSON.stringify(selector)+");const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,hit:e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))}})()");
    await this.mouse("mouseMoved",xy.x,xy.y);
    await sleep(160); // CSS hover reveals desktop item actions.
    const hit=await this.eval("(()=>{const e=document.querySelector("+JSON.stringify(selector)+");const r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));})()");
    assert.equal(hit,true,"target hit intercepted: "+selector);
    await this.mouse("mousePressed",xy.x,xy.y,1);
    await this.mouse("mouseReleased",xy.x,xy.y);
  }
}

const directory=mkdtempSync(join(tmpdir(),"questboard-flow-ui-"));
const repository=new SqliteQuestBoardRepository(join(directory,"isolated.sqlite"));
const service=new QuestBoardService(repository);
const actor={id:"human:flow-ui-fixture",provider:"human"};
const project=service.createProject({name:"Flow Chrome fixture"},actor);
const groupGoal="Keep video capture, encoding, and delivery synchronized.\nInvestigate frame stalls before changing transport.";
const group=service.createFlowWorkGroup({projectId:project.id,title:"Draggable group",goal:groupGoal,x:620,y:90,width:570,height:420},actor);
const compact=service.createInvestigationNode({projectId:project.id,title:"Short"},actor);
const rich=service.createInvestigationNode({projectId:project.id,title:"Long graph node title that needs to wrap into multiple lines",description:"Node details belong in the inspector."},actor);
const linkedItem=service.createInvestigationItem({nodeId:rich.id,title:"First very long item title that should wrap instead of being cropped off at the right edge",description:"Item details must be readable in the inspector, not on the card."},actor);
service.createInvestigationItem({nodeId:rich.id,title:"Second item content with another long title and a description",description:"More item details only in the scrollable side inspector."},actor);
for(let i=2;i<13;i++)service.createInvestigationItem({nodeId:rich.id,title:"Additional linked item "+i,description:"Long item detail ".repeat(12)},actor);
const returnItem=service.createInvestigationItem({nodeId:compact.id,title:"Return to main flow"},actor);
service.createInvestigationItemLink({fromItemId:linkedItem.id,toNodeId:compact.id,label:"next"},actor);
service.createInvestigationItemLink({fromItemId:returnItem.id,toNodeId:rich.id,label:"back"},actor);
let server,chrome,ws;
try {
  server=createQuestBoardHttpServer(service,{webRoot:join(process.cwd(),"web")});
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve)});
  chrome=spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",[
    "--headless=new","--use-mock-keychain","--password-store=basic","--disable-gpu","--disable-extensions","--disable-background-networking",
    "--no-first-run","--no-proxy-server","--disable-sync","--remote-allow-origins=*",
    "--remote-debugging-port=0","--window-size=1440,960",
    "--user-data-dir="+join(directory,"chrome"),"about:blank",
  ],{detached:true,stdio:"ignore"});
  let port;
  for(let i=0;i<170;i++){
    const f=join(directory,"chrome","DevToolsActivePort");
    if(existsSync(f)){port=Number(readFileSync(f,"utf8").split("\n")[0]);break}
    await sleep(75);
  }
  if(!port)throw Error("Chrome CDP port missing");
  const targets=await(await fetch("http://127.0.0.1:"+port+"/json/list")).json();
  ws=new WebSocket(targets.find(t=>t.type==="page").webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener("open",resolve,{once:true});ws.addEventListener("error",reject,{once:true})});
  const cdp=new CDP(ws);
  await cdp.call("Page.enable");await cdp.call("Runtime.enable");
  await cdp.call("Page.addScriptToEvaluateOnNewDocument",{source:`(() => {
    const originalFetch=window.fetch;
    window.fetch=(...args)=>String(args[0]).includes('/code-map')
      ? new Promise(resolve=>setTimeout(resolve,800)).then(()=>originalFetch(...args))
      : originalFetch(...args);
  })();`});
  await runFlowChecks(cdp);
} finally {
  if(ws)try{ws.close()}catch{}
  if(chrome?.pid)try{process.kill(-chrome.pid,"SIGKILL")}catch{try{chrome.kill("SIGKILL")}catch{}}
  if(server)await new Promise(resolve=>server.close(resolve));
  repository.close();
  rmSync(directory,{recursive:true,force:true});
}

async function runFlowChecks(cdp) {
  if(process.argv.includes("--fold-appearance-only"))return verifyFlowNavigation(cdp);
  if(process.argv.includes("--navigation-only"))return verifyFlowNavigation(cdp);
  if(process.argv.includes("--wire-continuity-only"))return verifyFlowWireContinuity(cdp);
  await cdp.call("Page.navigate",{url:"http://127.0.0.1:"+server.address().port+"/?view=investigation&flowDetail=full"});
  await cdp.wait("state.viewMode==='investigation' && document.querySelectorAll('.investigation-graph-node').length===2 && document.querySelector('.flow-work-group-actions button')","Flow fixture render");
  const initialFlowVisibleMs=await cdp.eval("Math.round(performance.now())");
  const firstVisibleWhileCodeMapLoading=await cdp.eval("state.codeMapLoading");
  assert.equal(firstVisibleWhileCodeMapLoading,true,"Flow must appear before delayed Code Map response");
  const refreshVisible=await cdp.eval(`(async()=>{
    const visible=()=>!document.querySelector('#investigation-board').classList.contains('hidden');
    const before=visible();
    const refresh=loadBoard();
    const during=visible();
    await refresh;
    return {before,during,after:visible()};
  })()`);
  assert.deepEqual(refreshVisible,{before:true,during:true,after:true},
    "refresh must preserve the already visible Flow board");
  console.log("FLOW_LOADING_FIRST_VISIBLE_MS="+initialFlowVisibleMs);
  await sleep(200);
  const spinnerModes=[];
  for (const mode of ["no-preference","reduce"]) {
    await cdp.call("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:mode}]});
    const before=await cdp.eval("(()=>{const card=document.querySelector('#board-loading');card.classList.remove('hidden');"+
      "const spinner=card.querySelector('.state-spinner');const style=getComputedStyle(spinner);"+
      "return {name:style.animationName,playState:style.animationPlayState,transform:style.transform};})()");
    await sleep(180);
    const after=await cdp.eval("getComputedStyle(document.querySelector('#board-loading .state-spinner')).transform");
    assert.equal(before.name,"spin","Loading board spinner animation must remain enabled for "+mode);
    assert.equal(before.playState,"running");
    assert.notEqual(after,before.transform,"Loading board spinner must visibly rotate for "+mode);
    spinnerModes.push(mode);
    await cdp.eval("document.querySelector('#board-loading').classList.add('hidden')");
  }
  await cdp.call("Emulation.setEmulatedMedia",{features:[]});
  const result=await cdp.eval("(()=>{const c=[...document.querySelectorAll('.investigation-graph-node')];"+
    "const rich=c.find(e=>e.textContent.includes('First very long item'));const small=c.find(e=>e!==rich);"+
    "const title=rich.querySelector('.investigation-item-title');"+
    "const b=document.querySelector('.flow-work-group-actions button[title=\"Edit visual group\"]');"+
    "const r=b.getBoundingClientRect();return {richHeight:rich.offsetHeight,smallHeight:small.offsetHeight,"+
    "richWidth:rich.offsetWidth,smallWidth:small.offsetWidth,nodeLayer:getComputedStyle(document.querySelector('.investigation-nodes')).pointerEvents,"+
    "descriptionInCard:Boolean(rich.querySelector('.investigation-item-description')),"+
    "nodeDescriptionInCard:Boolean(rich.querySelector('.investigation-graph-description')),"+
    "linkJumpCount:rich.querySelectorAll('.investigation-item-link-jump').length,"+
    "previewItemCount:rich.querySelectorAll('.investigation-item').length,moreItems:Boolean(rich.querySelector('.investigation-item-more')),"+
    "itemWhiteSpace:getComputedStyle(title).whiteSpace,itemHeight:title.offsetHeight,"+
    "itemLineHeight:parseFloat(getComputedStyle(title).lineHeight),"+
    "groupButtonHit:document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===b};})()");
  assert.ok(result.richHeight>result.smallHeight+60,"rich card did not grow with its content");
  assert.equal(result.richWidth,330,"Flow card width must match the MCP layout width");
  assert.equal(result.smallWidth,330,"short Flow card width must match the MCP layout width");
  const initialScene=flowLayoutScene(project.id,service.getInvestigationGraph(project.id));
  const measured=await measureFlowView(project.id,{
    viewportWidth:1440,viewportHeight:900,
    baseUrl:"http://127.0.0.1:"+server.address().port,
  });
  assert.equal(measured.cards.length,2,"measurement must return each actual rendered card");
  assert.equal(measured.cards.find(e=>e.entityId===rich.id)?.height,result.richHeight,
    "DOM geometry must match the live browser rich-card height");
  assert.equal(measured.cards.find(e=>e.entityId===compact.id)?.height,result.smallHeight,
    "DOM geometry must match the live browser small-card height");
  const measuredScene=withMeasuredFlowGeometry(initialScene,measured);
  assert.equal(measuredScene.elements.find(e=>e.entityId===rich.id)?.sizeSource,"browser_dom");
  // Compare an independently generated, browser-free SVG against live Chrome.
  // It is a semantic diagram, not a screenshot; record discrepancies explicitly.
  const generatedSvg=renderFlowSvg(initialScene,{width:1440,height:900});
  const generatedRich=generatedSvg.cards.find(e=>e.entityId===rich.id);
  const generatedSmall=generatedSvg.cards.find(e=>e.entityId===compact.id);
  const generatedGroup=generatedSvg.groups.find(e=>e.entityId===group.id);
  assert.ok(generatedSvg.svg.includes('<svg') && generatedSvg.svg.includes('marker-end='),
    "generated image must contain SVG content and directed arrows");
  assert.equal(generatedSvg.geometry.source,"svg_layout");
  assert.equal(generatedGroup.width,measured.groups[0].width);
  assert.equal(generatedGroup.height,measured.groups[0].height);
  assert.equal(generatedRich.width,measured.cards.find(e=>e.entityId===rich.id).width);
  assert.equal(generatedSmall.width,measured.cards.find(e=>e.entityId===compact.id).width);
  const linkedItemIdJson=JSON.stringify(linkedItem.id);
  const observedSvg=await cdp.eval(`(() => {
    const rows=[...document.querySelectorAll('#investigation-nodes [data-investigation-item-id]')];
    const titleLines=rows.map(row=>{const title=row.querySelector('.investigation-item-title');
      return {id:row.dataset.investigationItemId,lines:title
        ?Math.round(title.offsetHeight/parseFloat(getComputedStyle(title).lineHeight)):0};});
    const index=state.investigationItemLinks.findIndex(link=>link.fromItemId===${linkedItemIdJson});
    const paths=[...document.querySelectorAll('#investigation-edges path.investigation-flow-line')];
    return {titleLines,path:index>=0?paths[index]?.getAttribute('d'):null};
  })()`);
  const parseEndpoints=(d)=>{const nums=(d||"").match(/-?\d+(?:\.\d+)?/g)?.map(Number)||[];
    return nums.length>=4?{start:{x:nums[0],y:nums[1]},
      end:{x:nums[nums.length-2],y:nums[nums.length-1]}}:null;};
  const actualEnds=parseEndpoints(observedSvg.path);
  const generatedArrow=generatedSvg.connections.find(e=>e.fromItemId===linkedItem.id);
  assert.ok(actualEnds && generatedArrow,"browser and direct SVG must both contain the known directed arrow");
  const error=(a,b)=>Math.round(Math.hypot(a.x-b.x,a.y-b.y)*10)/10;
  const generatedComparison={
    cardWidthDeltaPx:{rich:generatedRich.width-result.richWidth,small:generatedSmall.width-result.smallWidth},
    cardHeightDeltaPx:{rich:generatedRich.height-result.richHeight,small:generatedSmall.height-result.smallHeight},
    groupWidthDeltaPx:generatedGroup.width-measured.groups[0].width,
    groupHeightDeltaPx:generatedGroup.height-measured.groups[0].height,
    itemTitleLineCounts:{generated:generatedRich.itemLineCounts,actual:observedSvg.titleLines
      .filter(e=>[linkedItem.id,...initialScene.elements.find(e=>e.entityId===rich.id).previewItems.map(i=>i.id)].includes(e.id))
      .map(e=>e.lines)},
    arrowStartDeviationPx:error(generatedArrow.start,actualEnds.start),
    arrowEndDeviationPx:error(generatedArrow.end,actualEnds.end),
    svgBytes:Buffer.byteLength(generatedSvg.svg),imageSource:generatedSvg.geometry.source,
  };
  console.log("FLOW_SVG_COMPARISON="+JSON.stringify(generatedComparison));
  const pngModuleName="@resvg/resvg-js";
  if(await import(pngModuleName).then(()=>true).catch(()=>false)){
    const generatedPng=await renderFlowPng(initialScene,{width:1440,height:900});
    const pngBytes=Buffer.from(generatedPng.imageBase64,"base64");
    assert.equal(pngBytes.subarray(0,8).toString("hex"),"89504e470d0a1a0a",
      "Direct PNG generation must return real PNG bytes without using Chrome");
    assert.equal(pngBytes.readUInt32BE(16),1440);
    assert.equal(pngBytes.readUInt32BE(20),900);
    console.log("FLOW_DIRECT_PNG="+JSON.stringify({status:"PASS",bytes:pngBytes.length,
      source:generatedPng.geometry.source}));
  }else{
    console.log("FLOW_DIRECT_PNG="+JSON.stringify({status:"NOT_VERIFIED",
      reason:"SVG rasterizer dependency unavailable"}));
  }
  const previousPort=process.env.QUESTBOARD_PORT;
  process.env.QUESTBOARD_PORT=String(server.address().port);
  try {
    const exact=await executeQuestBoardAgentTool(service,"questboard_get_flow_visual_layout",{
      projectId:project.id,geometryMode:"browser_dom",limit:10,
    });
    assert.equal(exact.geometry.cardDimensions,"browser_dom");
    assert.equal(exact.geometry.overlapAccuracy,"browser_dom");
    assert.equal(exact.elements.find(e=>e.entityId===rich.id)?.height,result.richHeight);
  } finally {
    if(previousPort===undefined)delete process.env.QUESTBOARD_PORT;
    else process.env.QUESTBOARD_PORT=previousPort;
  }
  const richEstimate=initialScene.elements.find(e=>e.entityId===rich.id);
  const smallEstimate=initialScene.elements.find(e=>e.entityId===compact.id);
  const estimateErrors={rich:richEstimate.height-result.richHeight,small:smallEstimate.height-result.smallHeight};
  console.log("FLOW_ESTIMATE_COMPARISON="+JSON.stringify({estimated:{rich:richEstimate.height,small:smallEstimate.height},
    actual:{rich:result.richHeight,small:result.smallHeight},errors:estimateErrors}));
  assert.ok(Math.abs(estimateErrors.rich)<=20 && Math.abs(estimateErrors.small)<=10,
    "browser-free estimates must stay close to the observed CSS fixture, not merely overestimate");
  assert.ok(result.richWidth<=330 && result.smallWidth>=270,"card width was not bounded");
  assert.equal(result.descriptionInCard,false);
  assert.equal(result.nodeDescriptionInCard,false);
  assert.equal(result.linkJumpCount,1);
  assert.equal(result.previewItemCount,4);
  assert.equal(result.moreItems,true);
  assert.equal(result.itemWhiteSpace,"normal");
  assert.ok(result.itemHeight>result.itemLineHeight*1.75,"item title did not wrap");
  assert.equal(result.nodeLayer,"none");
  assert.equal(result.groupButtonHit,true,"work group button intercepted by node layer");
  const groupHeader=await cdp.eval("(()=>{const h=document.querySelector('.investigation-group-head');"+
    "return {text:h.textContent,goalText:h.querySelector('.investigation-group-goal')?.textContent,"+
    "titleFont:parseFloat(getComputedStyle(h.querySelector('.investigation-group-title')).fontSize),"+
    "goalDisplayed:!h.textContent.includes('synchronized.')};})()");
  assert.equal(groupHeader.goalText,"Goal");
  assert.ok(groupHeader.goalDisplayed && groupHeader.titleFont>=13,
    "group header must be concise and legible instead of showing the full goal inline");
  await cdp.click(".investigation-group-head");
  assert.equal(await cdp.eval("state.selectedFlowGroupId"),group.id,
    "clicking the group heading should select that group");
  assert.equal(await cdp.eval("document.querySelector('#investigation-inspector-title').textContent"),group.title);
  const goalView=await cdp.eval("(()=>{const p=document.querySelector('.flow-group-goal-text');"+
    "return {text:p?.textContent,font:parseFloat(getComputedStyle(p).fontSize),"+
    "select:getComputedStyle(p).userSelect,kicker:document.querySelector('.investigation-inspector-kicker').textContent};})()");
  assert.equal(goalView.text,groupGoal,"group goal must be readable in full");
  assert.ok(goalView.font>=14 && goalView.select==="text","goal must be legible and selectable");
  assert.equal(goalView.kicker,"Selected group");
  await cdp.eval("window.__groupGoalPrompts=[];window.prompt=(text)=>{window.__groupGoalPrompts.push(text);return null;}");
  await cdp.click(".investigation-inspector-actions button:nth-child(2)");
  assert.ok((await cdp.eval("window.__groupGoalPrompts")).some(text=>text.includes("Flow group title")),
    "selected group inspector must provide a working edit action");
  await cdp.click("#investigation-inspector-close");
  const groupCollision=await cdp.eval("(()=>{const g=state.flowWorkGroups[0];"+
    "const shell=document.querySelector('.flow-work-group');const card=document.querySelector('.investigation-graph-node');"+
    "const old={x:g.x,y:g.y};g.x=parseFloat(card.style.left);g.y=parseFloat(card.style.top);"+
    "shell.style.left=g.x+'px';shell.style.top=g.y+'px';placeFlowGroupHeaders();"+
    "const head=shell.querySelector('.investigation-group-head');const h=head.getBoundingClientRect();"+
    "const cards=[...document.querySelectorAll('.investigation-graph-node')];"+
    "const overlaps=cards.some(c=>{const r=c.getBoundingClientRect();"+
    "return h.left<r.right&&h.right>r.left&&h.top<r.bottom&&h.bottom>r.top;});"+
    "const hit=head.contains(document.elementFromPoint(h.left+h.width/2,h.top+h.height/2));"+
    "g.x=old.x;g.y=old.y;shell.style.left=g.x+'px';shell.style.top=g.y+'px';placeFlowGroupHeaders();"+
    "return {overlaps,hit,placement:head.dataset.placement};})()");
  assert.equal(groupCollision.overlaps,false,"group header must avoid covering node cards");
  assert.equal(groupCollision.hit,true,"repositioned group header must remain clickable");

  await cdp.eval("window.__flowPrompts=[];window.prompt=(text)=>{window.__flowPrompts.push(text);return null;}");
  await cdp.click(".flow-work-group-actions button[title='Edit visual group']");
  assert.ok((await cdp.eval("window.__flowPrompts")).some(s=>s.includes("Flow group title")));
  await cdp.click(".investigation-graph-node .investigation-item-actions button[title='Edit item']");
  assert.ok((await cdp.eval("window.__flowPrompts")).some(s=>s.includes("Item title")));
  await cdp.click(".investigation-graph-node .graph-add-button[title='Add item']");
  assert.ok((await cdp.eval("window.__flowPrompts")).some(s=>s.includes("Item title")));
  await cdp.click(".investigation-graph-node .investigation-node-head button[title='Edit node']");
  assert.ok((await cdp.eval("window.__flowPrompts")).some(s=>s.includes("Node title")));

  const drag=await cdp.eval("(()=>{const c=[...document.querySelectorAll('.investigation-graph-node')].find(e=>e.textContent.includes('First very long item'));"+
    "const r=c.querySelector('.investigation-item-title').getBoundingClientRect();return {x:r.left+25,y:r.top+7,left:parseFloat(c.style.left)};})()");
  assert.equal(await cdp.eval("state.flowEditMode"),false,"default layout must be locked");
  await cdp.mouse("mouseMoved",drag.x,drag.y);
  await cdp.mouse("mousePressed",drag.x,drag.y,1);
  await cdp.mouse("mouseMoved",drag.x+95,drag.y+54,1);
  await cdp.mouse("mouseReleased",drag.x+95,drag.y+54);
  const locked=await cdp.eval("(()=>{const c=[...document.querySelectorAll('.investigation-graph-node')].find(e=>e.textContent.includes('First very long item'));"+
    "return {left:parseFloat(c.style.left),selection:getSelection().toString()};})()");
  assert.equal(locked.left,drag.left,"normal mode must never move a card by dragging");
  await cdp.click("#investigation-edit-mode");
  assert.equal(await cdp.eval("state.flowEditMode"),true);
  assert.ok(await cdp.eval("document.getElementById('flow-edit-history').offsetHeight>0"));
  await cdp.mouse("mouseMoved",drag.x,drag.y);
  await cdp.mouse("mousePressed",drag.x,drag.y,1);
  await cdp.mouse("mouseMoved",drag.x+95,drag.y+54,1);
  await cdp.mouse("mouseReleased",drag.x+95,drag.y+54);
  const moved=await cdp.eval("(()=>{const c=[...document.querySelectorAll('.investigation-graph-node')].find(e=>e.textContent.includes('First very long item'));"+
    "return {left:parseFloat(c.style.left),selection:getSelection().toString()};})()");
  assert.ok(moved.left>drag.left+10,"Edit layout must enable node dragging");
  assert.equal(moved.selection,"","drag selected text");

  if (await cdp.eval("!document.querySelector('#investigation-inspector').classList.contains('hidden')")) {
    await cdp.click("#investigation-inspector-close");
  }
  await cdp.wait("state.investigationHistoryBusy===false","previous node drag saved");
  await cdp.click("#investigation-undo");
  await cdp.wait("!state.investigationHistoryBusy && state.investigationRedo.length>0","toolbar undo completed");
  await cdp.click("#investigation-redo");
  await cdp.wait("!state.investigationHistoryBusy && state.investigationRedo.length===0","toolbar redo completed");
  assert.ok(await cdp.eval("Math.abs(parseFloat([...document.querySelectorAll('.investigation-graph-node')].find(e=>e.textContent.includes('First very long item')).style.left)-"+moved.left+")<.1"));
  await cdp.eval("state.investigationPan.x -= 200; applyInvestigationViewport()");
  const handle=await cdp.eval("(()=>{const e=document.querySelector('.flow-work-group-resize');const r=e.getBoundingClientRect();"+
    "return {x:r.left+r.width/2,y:r.top+r.height/2,display:getComputedStyle(e).display,hit:document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===e};})()");
  assert.equal(handle.display,"block");
  assert.equal(handle.hit,true,"group resize handle must be usable in edit mode");
  await cdp.mouse("mouseMoved",handle.x,handle.y);
  await cdp.mouse("mousePressed",handle.x,handle.y,1);
  await cdp.mouse("mouseMoved",handle.x+75,handle.y+55,1);
  await cdp.mouse("mouseReleased",handle.x+75,handle.y+55);
  await sleep(180);
  const resized=service.getFlowWorkGroup(group.id);
  assert.ok(resized.width>group.width && resized.height>group.height,"group dimensions must persist in edit mode");
  await cdp.click("#investigation-edit-mode");
  assert.equal(await cdp.eval("state.flowEditMode"),false);
  assert.equal(await cdp.eval("getComputedStyle(document.querySelector('.flow-work-group-resize')).display"),"none");

  const wheelPoint=await cdp.eval("(()=>{const r=document.querySelector('#investigation-board').getBoundingClientRect();"+
    "return {x:r.left+r.width*.45,y:r.top+r.height*.5};})()");
  const beforeWheel=await cdp.eval("({zoom:state.investigationZoom,scroll:document.querySelector('#investigation-board').scrollTop})");
  await cdp.call("Input.dispatchMouseEvent",{type:"mouseWheel",x:wheelPoint.x,y:wheelPoint.y,deltaX:0,deltaY:160});
  await sleep(160);
  const afterWheel=await cdp.eval("({zoom:state.investigationZoom,scroll:document.querySelector('#investigation-board').scrollTop})");
  assert.ok(afterWheel.zoom<beforeWheel.zoom,"Flow wheel must zoom rather than pan");
  assert.equal(afterWheel.scroll,beforeWheel.scroll);

  await cdp.eval("(()=>{const c=[...document.querySelectorAll('.investigation-graph-node')].find(e=>e.textContent.includes('First very long item'));c.querySelector('.investigation-node-title').click();})()");
  await cdp.wait("!document.querySelector('#investigation-inspector').classList.contains('hidden')","inspector open");
  const readability=await cdp.eval("(()=>{const inspector=document.querySelector('#investigation-inspector');"+
    "const font=s=>parseFloat(getComputedStyle(document.querySelector(s)).fontSize);"+
    "return {width:inspector.getBoundingClientRect().width,title:font('#investigation-inspector-title'),"+
    "item:font('.investigation-inspector-item-title'),jump:font('.investigation-target-jump'),"+
    "metrics:inspector.querySelectorAll('.investigation-inspector-metric').length,"+
    "descriptionClosed:!inspector.querySelector('.investigation-inspector-node-detail').open,"+
    "itemDescriptionClosed:!inspector.querySelector('.investigation-inspector-item-detail').open,"+
    "additionalClosed:!inspector.querySelector('.investigation-inspector-extra').open};})()");
  assert.ok(readability.width>=350,"inspector should provide room for readable text");
  assert.ok(readability.title>=17 && readability.item>=14 && readability.jump>=12,
    "selected node content must have readable text sizes");
  assert.equal(readability.metrics,0,"repeated summary metrics should be removed");
  assert.ok(readability.descriptionClosed && readability.itemDescriptionClosed && readability.additionalClosed,
    "supplementary details should start collapsed");
  const inspect=await cdp.eval("(()=>{const b=document.querySelector('#investigation-inspector-body');const r=b.getBoundingClientRect();"+
    "return {x:r.left+r.width/2,y:r.top+r.height/2,scrollHeight:b.scrollHeight,clientHeight:b.clientHeight,zoom:state.investigationZoom};})()");
  assert.ok(inspect.scrollHeight>inspect.clientHeight,"many item details should overflow the inspector");
  await cdp.call("Input.dispatchMouseEvent",{type:"mouseWheel",x:inspect.x,y:inspect.y,deltaX:0,deltaY:300});
  await sleep(160);
  const scrolled=await cdp.eval("({top:document.querySelector('#investigation-inspector-body').scrollTop,zoom:state.investigationZoom})");
  assert.ok(scrolled.top>0,"wheel over inspector must scroll item details");
  assert.equal(scrolled.zoom,inspect.zoom,"inspector wheel must never zoom Flow");

  assert.equal(await cdp.eval("document.querySelector('.investigation-inspector-description').textContent"),"Node details belong in the inspector.");
  await cdp.eval("document.querySelector('.investigation-inspector-item-targets .investigation-target-jump').click()");
  assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),compact.id,"inspector outgoing connection must navigate to destination");
  assert.equal(await cdp.eval("document.querySelector('#investigation-inspector-title').textContent"),"Short");
  await cdp.eval("(()=>{const button=[...document.querySelectorAll('.investigation-inspector-section button')].find(b=>b.title.startsWith('Go to source item:'));if(!button)throw Error('Missing source item navigation');button.click();})()");
  assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),rich.id,"incoming connection must navigate to source node");
  assert.equal(await cdp.eval("(()=>{const row=document.querySelector('[data-inspector-item-id="+JSON.stringify(linkedItem.id)+"]');return Boolean(row?.classList.contains('inspector-focus'));})()"),true,"source item must be highlighted in inspector");
  await cdp.eval("document.querySelector('.investigation-graph-node.selected .investigation-item-link-jump').click()");
  assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),compact.id,"card item connection button must navigate");

  await cdp.call("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:1});
  await cdp.wait("matchMedia('(pointer: coarse)').matches","touch pointer emulation");
  await sleep(200); // Wait for the CSS opacity transition before asserting its settled value.
  const touch=await cdp.eval("(()=>{const s=getComputedStyle(document.querySelector('.investigation-item-actions'));"+
    "return {visibility:s.visibility,pointerEvents:s.pointerEvents,opacity:s.opacity};})()");
  assert.equal(touch.visibility,"visible");
  assert.equal(touch.pointerEvents,"auto");
  assert.equal(touch.opacity,"1");
  const oldCapturePort=process.env.QUESTBOARD_PORT;
  process.env.QUESTBOARD_PORT=String(server.address().port);
  let capture;
  try{
    const handler=createQuestBoardMcpHandler(service,"flow-capture-e2e");
    const rpc=await handler.handle({jsonrpc:"2.0",id:77,method:"tools/call",
      params:{name:"questboard_capture_flow_view",arguments:{
        projectId:project.id,viewportWidth:1100,viewportHeight:700}}});
    assert.equal(rpc.result.isError,undefined,"Flow MCP capture must succeed");
    assert.equal(rpc.result.content[0].type,"image");
    assert.equal(rpc.result.content[0].mimeType,"image/png");
    assert.equal(Buffer.from(rpc.result.content[0].data,"base64").subarray(0,8).toString("hex"),"89504e470d0a1a0a");
    capture=rpc.result.structuredContent;
    assert.equal(capture.geometry.source,"browser_dom");
    assert.equal(capture.cards.length,2);
    assert.equal(capture.groups.length,1);
    assert.equal(capture.cards.find(c=>c.entityId===rich.id).width,330);
    // Test a clear physical gap and then a real collision. An estimate
    // may still disagree, but calibration must not require a false positive.
    const viewportWidth=1100;
    const actualHeight=capture.cards.find(c=>c.entityId===rich.id).height;
    const estimate=flowLayoutScene(project.id,service.getInvestigationGraph(project.id),viewportWidth)
      .elements.find(e=>e.entityId===rich.id).height;
    const x=100,y=100,gap=30;
    service.setBoardPosition(project.id,{entityType:"investigation_node",entityId:rich.id,x,y},actor);
    const placeCompact=offset=>service.setBoardPosition(project.id,{
      entityType:"investigation_node",entityId:compact.id,x,y:y+actualHeight+offset
    },actor);
    placeCompact(gap);
    const read=async(mode,id)=>{
      const rpc=await handler.handle({jsonrpc:"2.0",id,method:"tools/call",params:{
        name:"questboard_get_flow_visual_layout",arguments:{projectId:project.id,viewportWidth,geometryMode:mode}
      }});
      assert.equal(rpc.result.isError,undefined,JSON.stringify(rpc.result));
      return rpc.result.structuredContent;
    };
    const before=service.getInvestigationGraph(project.id).positions;
    const potential=await read("estimated",78);
    const measuredClear=await read("browser_dom",79);
    const cardPair=result=>result.overlaps.some(o=>o.kind==="card_card"
      && [o.firstId,o.secondId].includes(rich.id)&&[o.firstId,o.secondId].includes(compact.id));
    assert.equal(cardPair(potential),false,"calibrated estimate must preserve the 30px gap");
    assert.equal(cardPair(measuredClear),false,"real browser geometry must confirm the clear gap");
    assert.deepEqual(service.getInvestigationGraph(project.id).positions,before,"layout reads must not move cards");
    placeCompact(-12);
    const measuredHit=await read("browser_dom",80);
    const estimatedHit=await read("estimated",81);
    assert.ok(cardPair(measuredHit),"real browser must still report genuine collisions");
    console.log("FLOW_OVERLAP_COUNTEREXAMPLE="+JSON.stringify({actualHeight,estimate,gap,
      estimatedOverlap:cardPair(potential),actualOverlap:cardPair(measuredClear),actualCollision:cardPair(measuredHit)}));
    assert.ok(cardPair(estimatedHit),"estimated layout must still detect the genuine collision fixture");
    assert.equal(estimatedHit.geometry.overlapVerification,"unverified");
    assert.deepEqual(estimatedHit.overlapVerificationRequest,{tool:"questboard_get_flow_visual_layout",
      arguments:{projectId:project.id,viewportWidth,geometryMode:"browser_dom"}});
    assert.equal(measuredClear.geometry.overlapVerification,"browser_dom_verified");
    assert.equal(measuredHit.geometry.overlapVerification,"browser_dom_verified");
    assert.equal(measuredClear.overlapVerificationRequest,undefined);
    assert.equal(measuredHit.overlapVerificationRequest,undefined);
  }finally{
    if(oldCapturePort===undefined)delete process.env.QUESTBOARD_PORT;
    else process.env.QUESTBOARD_PORT=oldCapturePort;
  }
  const calibration=service.createProject({name:"Flow height calibration"},actor);
  const longKorean="서버프로그래밍팀에서발생하는네트워크연결복구문제를정확하게분석하고검증된결과를기록합니다";
  const longEnglish="Compare the implementation and regression tests before changing the current behavior of the remote connection.";
  const cases=[
    ["empty",[]],["short",["Short item"]],["short-four",["One","Two","Three","Four"]],
    ["english",[longEnglish]],["english-four",Array(4).fill(longEnglish)],
    ["korean",[longKorean]],["korean-four",Array(4).fill(longKorean)],
    ["mixed",Array(4).fill("연결 복구 타임라인 TCP relay frame pacing "+longKorean)],
    ["identifier",["VeryLongIdentifierWithoutWhitespace".repeat(4)]],
    ["overflow",Array(6).fill(longEnglish)],
    ["wide-narrow",["WWW iii WWW iii WWW iii WWW iii WWW iii WWW iii WWW iii WWW iii"]],
  ];
  cases.push(
    ["wide-boundary",Array(4).fill("W".repeat(21))],
    ["wide-boundary-2",Array(4).fill("W".repeat(43))],
    ["hangul-boundary",Array(4).fill("한".repeat(24))],
    ["mixed-boundary",Array(4).fill("W".repeat(20)+"한")],
    ["digits",Array(4).fill("8".repeat(33))],
    ["narrow",Array(4).fill("i".repeat(68))],
    ["rev10-korean-spaced",Array(4).fill("변경 파일만 다시 분석하여 호출 관계 및 실제 코드 맵 결과를 검증합니다")],
    ["rev10-mixed-technical",Array(4).fill("PHP Code Map 증분 인덱싱: changedPaths 기반 변경 파일 분석 및 기존 스냅샷 병합 검증")],
    ["rev10-hyphenated",Array(4).fill("cross-platform browser-dom geometry / flow-visual-layout estimated-height calibration")],
    ["rev10-path",Array(4).fill("src/application/flow-visual-layout.ts / scripts/flow-ui-chrome-e2e.mjs")],
    ["rev10-varied",[longKorean, longEnglish, "작업 그룹의 상대적인 위치를 보존하고 기존 좌표를 유지합니다", "Validate browser_dom / estimated layout preview"]],
  );
  const ids=new Map();
  for(const [name,titles] of cases){
    const n=service.createInvestigationNode({projectId:calibration.id,title:name},actor);
    ids.set(n.id,name);
    for(const title of titles)service.createInvestigationItem({nodeId:n.id,title},actor);
  }
  const expectedScene=flowLayoutScene(calibration.id,service.getInvestigationGraph(calibration.id),1440);
  const actualScene=await measureFlowView(calibration.id,{viewportWidth:1440,viewportHeight:900,
    baseUrl:"http://127.0.0.1:"+server.address().port});
  assert.equal(actualScene.cards.length,cases.length);
  const heights=actualScene.cards.map(c=>{
    const estimate=expectedScene.elements.find(e=>e.entityId===c.entityId).height;
    return {name:ids.get(c.entityId),actual:c.height,estimated:estimate,error:estimate-c.height};
  });
  console.log("FLOW_HEIGHT_MATRIX="+JSON.stringify(heights));
  // Font-family sensitivity is diagnostic, not a substitute for Windows acceptance.
  await cdp.call("Emulation.setTouchEmulationEnabled",{enabled:false});
  await cdp.call("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await cdp.eval(`localStorage.setItem('questboard.projectId',${JSON.stringify(calibration.id)})`);
  await cdp.call("Page.navigate",{url:"http://127.0.0.1:"+server.address().port+"/?view=investigation&flowDetail=full"});
  await cdp.wait(`typeof state!=='undefined' && state.boardLoadedProjectId===${JSON.stringify(calibration.id)} && document.querySelectorAll('.investigation-graph-node').length===${cases.length}`,"font calibration render");
  const fontMatrix=[];
  for(const family of ["", "Arial, sans-serif", "Helvetica Neue, sans-serif"]){
    const rows=await cdp.eval(`(async()=>{
      document.documentElement.style.fontFamily=${JSON.stringify(family)};
      await document.fonts.ready;
      return [...document.querySelectorAll('.investigation-graph-node')].map(card=>({
        id:card.dataset.entityId,height:card.offsetHeight,
        rows:[...card.querySelectorAll('.investigation-item')].map(row=>{
          const t=row.querySelector('.investigation-item-title'), s=getComputedStyle(t);
          return {width:t.offsetWidth,height:row.offsetHeight,lines:Math.round(t.offsetHeight/parseFloat(s.lineHeight)),font:s.fontFamily,weight:s.fontWeight};
        })
      }));
    })()`);
    assert.equal(rows.length,cases.length);
    fontMatrix.push({family:family||"default",cards:rows.map(c=>({name:ids.get(c.id),actual:c.height,
      error:expectedScene.elements.find(e=>e.entityId===c.id).height-c.height,rows:c.rows}))});
  }
  await cdp.eval("document.documentElement.style.fontFamily=''");
  console.log("FLOW_FONT_SENSITIVITY="+JSON.stringify(fontMatrix.map(f=>({family:f.family,
    rowWidths:[...new Set(f.cards.flatMap(c=>c.rows.map(r=>r.width)))],
    font:f.cards.flatMap(c=>c.rows)[0]?.font,weight:f.cards.flatMap(c=>c.rows)[0]?.weight,
    cards:f.cards.map(c=>({name:c.name,actual:c.actual,error:c.error,lines:c.rows.map(r=>r.lines),rowHeights:c.rows.map(r=>r.height)}))}))));
  const arranged=service.arrangeProjectFlowLayout(calibration.id,{mode:"grid",columns:1},actor);
  assert.ok(arranged.applied>0,"automatic arrangement must persist positions");
  const arrangedScene=flowLayoutScene(calibration.id,service.getInvestigationGraph(calibration.id),1440);
  const arrangedDom=await measureFlowView(calibration.id,{viewportWidth:1440,viewportHeight:900,
    baseUrl:"http://127.0.0.1:"+server.address().port});
  const actualArranged=withMeasuredFlowGeometry(arrangedScene,arrangedDom);
  const actualOverlaps=actualArranged.overlaps.filter(o=>o.kind==="card_card");
  const ordered=[...arrangedDom.cards].sort((a,b)=>a.y-b.y);
  const gaps=ordered.slice(1).map((card,i)=>card.y-ordered[i].y-ordered[i].height);
  console.log("FLOW_AUTO_LAYOUT_DOM="+JSON.stringify({applied:arranged.applied,
    estimatedOverlaps:arrangedScene.overlaps.length,actualOverlaps:actualOverlaps.length,minGap:Math.min(...gaps)}));
  assert.equal(actualOverlaps.length,0,"automatic layout must not produce real card collisions");
  assert.ok(heights.reduce((sum,c)=>sum+Math.abs(c.error),0)/heights.length<=12,
    "calibration must reduce mean absolute height error across varied titles");
  assert.ok(heights.every(c=>Math.abs(c.error)<=30),"no fixture should exceed the requested 30px spacing");
  // Measured MCP preview and atomic apply must use the same actual heights.
  const mp=service.createProject({name:"Measured arrangement fixture"},actor);
  const ma=service.createInvestigationNode({projectId:mp.id,title:"First"},actor);
  const mb=service.createInvestigationNode({projectId:mp.id,title:"Second"},actor);
  const mc=service.createInvestigationNode({projectId:mp.id,title:"Third"},actor);
  for(let i=0;i<4;i++)service.createInvestigationItem({nodeId:ma.id,title:longEnglish},actor);
  for(const [i,n] of [ma,mb,mc].entries())service.setBoardPosition(mp.id,{entityType:"investigation_node",entityId:n.id,x:40,y:90+i*10},actor);
  const measuredPort=process.env.QUESTBOARD_PORT;
  process.env.QUESTBOARD_PORT=String(server.address().port);
  try {
    const h=createQuestBoardMcpHandler(service,"measured-arrangement-e2e");
    let rpcId=100;
    const call=async(name,args)=>{
      const reply=await h.handle({jsonrpc:"2.0",id:rpcId++,method:"tools/call",params:{name,arguments:args}});
      assert.equal(reply.result.isError,undefined,JSON.stringify(reply.result));
      return reply.result.structuredContent;
    };
    const opts={projectId:mp.id,mode:"flow"};
    const beforePositions=service.listBoardPositions(mp.id);
    const exactBefore=await call("questboard_get_flow_visual_layout",{projectId:mp.id,geometryMode:"browser_dom"});
    const firstHeight=exactBefore.elements.find(e=>e.entityId===ma.id).height;
    const estimated=await call("questboard_arrange_flow_visual_layout",opts);
    const measuredOpts={...opts,geometryMode:"browser_dom",viewportWidth:1440};
    const preview=await call("questboard_arrange_flow_visual_layout",{...measuredOpts,changeLimit:1});
    assert.equal(preview.geometryMode,"browser_dom");
    assert.equal(preview.changePage.nextOffset,1);
    const page2=await call("questboard_arrange_flow_visual_layout",{...measuredOpts,changeLimit:1,changeOffset:1,expectedArrangementDigest:preview.arrangementDigest});
    assert.equal(page2.arrangementDigest,preview.arrangementDigest);
    const planned=[...preview.changes,...page2.changes];
    assert.equal(planned.find(c=>c.entityId===mb.id).y,90+firstHeight+28);
    assert.notEqual(estimated.changes.find(c=>c.entityId===mb.id).y,planned.find(c=>c.entityId===mb.id).y,"fixture must distinguish measured from estimated heights");
    assert.deepEqual(service.listBoardPositions(mp.id),beforePositions);
    const request={...measuredOpts,actor,requestId:"chrome-measured-arrange-001",expectedLayoutDigest:preview.layoutDigest,expectedArrangementDigest:preview.arrangementDigest};
    const applied=await call("questboard_apply_project_flow_arrangement",request);
    assert.equal(applied.applied,planned.length);
    for(const change of planned){
      const stored=service.listBoardPositions(mp.id).find(p=>p.entityId===change.entityId);
      assert.deepEqual([stored.x,stored.y],[change.x,change.y]);
    }
    const actual=await call("questboard_get_flow_visual_layout",{projectId:mp.id,geometryMode:"browser_dom"});
    assert.equal(actual.overlapCount,0);
    const cards=[...actual.elements].sort((a,b)=>a.y-b.y);
    assert.deepEqual(cards.slice(1).map((c,i)=>c.y-cards[i].y-cards[i].height),[28,28]);
    const replay=await call("questboard_apply_project_flow_arrangement",request);
    assert.deepEqual(replay,applied);
    console.log("FLOW_MEASURED_ARRANGEMENT="+JSON.stringify({firstHeight,estimatedSecondY:estimated.changes.find(c=>c.entityId===mb.id).y,measuredSecondY:planned.find(c=>c.entityId===mb.id).y,applied:applied.applied,actualOverlaps:actual.overlapCount,actualGaps:[28,28]}));
    // A real 10px overlap should move just one card, not rearrange the board.
    const rp=service.createProject({name:"Overlap repair fixture"},actor);
    const ra=service.createInvestigationNode({projectId:rp.id,title:"Left"},actor);
    const rb=service.createInvestigationNode({projectId:rp.id,title:"Right"},actor);
    const rc=service.createInvestigationNode({projectId:rp.id,title:"Unrelated"},actor);
    for(const [i,n] of [ra,rb,rc].entries())service.setBoardPosition(rp.id,{entityType:"investigation_node",entityId:n.id,x:[40,360,900][i],y:90},actor);
    const beforeRepair=service.listBoardPositions(rp.id);
    const repairOpts={projectId:rp.id,mode:"resolve_overlaps"};
    const repair=await call("questboard_arrange_flow_visual_layout",repairOpts);
    assert.equal(repair.geometryMode,"browser_dom");
    assert.deepEqual(repair.changes,[{entityType:"investigation_node",entityId:rb.id,x:370,y:90}]);
    assert.deepEqual(service.listBoardPositions(rp.id),beforeRepair);
    const repaired=await call("questboard_apply_project_flow_arrangement",{...repairOpts,actor,requestId:"chrome-resolve-overlap-001",expectedLayoutDigest:repair.layoutDigest,expectedArrangementDigest:repair.arrangementDigest});
    assert.equal(repaired.applied,1);
    assert.deepEqual(service.listBoardPositions(rp.id).filter(p=>p.entityId!==rb.id),beforeRepair.filter(p=>p.entityId!==rb.id));
    const repairedDom=await call("questboard_get_flow_visual_layout",{projectId:rp.id,geometryMode:"browser_dom"});
    assert.equal(repairedDom.overlapCount,0);
    const repeated=await call("questboard_arrange_flow_visual_layout",repairOpts);
    assert.equal(repeated.changeCount,0);
    console.log("FLOW_RESOLVE_OVERLAPS="+JSON.stringify({moved:repaired.applied,dx:10,unrelatedUnchanged:true,actualOverlaps:repairedDom.overlapCount,repeatChanges:repeated.changeCount}));
    // Real narrow-viewport regression: a saved card moving out of the default
    // column must not silently pull an unrelated automatic card from y311 to y90.
    const sp=service.createProject({name:"Scoped reflow fixture"},actor);
    const sg=service.createFlowWorkGroup({projectId:sp.id,title:"Selected",x:400,y:90,width:400,height:600},actor);
    const sa=service.createInvestigationNode({projectId:sp.id,title:"Inside"},actor);
    const sb=service.createInvestigationNode({projectId:sp.id,title:"Outside"},actor);
    service.setFlowWorkGroupMembership({groupId:sg.id,entityType:"investigation_node",entityId:sa.id},actor);
    service.setBoardPosition(sp.id,{entityType:"investigation_node",entityId:sa.id,x:40,y:200},actor);
    const measureScoped=()=>measureFlowView(sp.id,{viewportWidth:400});
    const scopedBefore=await measureScoped();
    const outsideBefore=scopedBefore.cards.find(c=>c.entityId===sb.id);
    assert.equal(outsideBefore.y,311);
    for(const mode of ["grid","flow"]){
      await assert.rejects(service.previewMeasuredFlowArrangement(sp.id,{mode,groupId:sg.id},400,measureScoped),/unsaved cards outside/);
    }
    assert.equal(service.listBoardPositions(sp.id).length,1);
    service.setBoardPosition(sp.id,{entityType:"investigation_node",entityId:sb.id,x:outsideBefore.x,y:outsideBefore.y},actor);
    const scopeOptions={mode:"flow",groupId:sg.id};
    const scopedPreview=await service.previewMeasuredFlowArrangement(sp.id,scopeOptions,400,measureScoped);
    const scopedApplied=await service.applyMeasuredFlowArrangement(sp.id,scopeOptions,400,measureScoped,actor,
      {requestId:"chrome-scoped-reflow-001"},scopedPreview.layoutDigest,scopedPreview.arrangementDigest);
    const scopedAfter=await measureScoped();
    assert.deepEqual(scopedAfter.cards.find(c=>c.entityId===sb.id),outsideBefore);
    assert.equal(scopedApplied.applied,1);
    console.log("FLOW_SCOPED_REFLOW_GUARD="+JSON.stringify({blockedModes:["grid","flow"],outsideYBefore:outsideBefore.y,outsideYAfter:scopedAfter.cards.find(c=>c.entityId===sb.id).y,applied:scopedApplied.applied}));
    // Collapsed ancestors are display representatives, never destructive layout changes.
    const cp=service.createProject({name:"Nested collapse fixture"},actor);
    const root=service.createFlowWorkGroup({projectId:cp.id,title:"Outer",x:40,y:90,width:850,height:650},actor);
    const child=service.createFlowWorkGroup({projectId:cp.id,title:"Inner",parentGroupId:root.id,x:60,y:190,width:400,height:400},actor);
    const a=service.createInvestigationNode({projectId:cp.id,title:"Nested member"},actor);
    const b=service.createInvestigationNode({projectId:cp.id,title:"Direct member"},actor);
    const c=service.createInvestigationNode({projectId:cp.id,title:"Outside"},actor);
    for(const [n,g,x,y] of [[a,child,80,260],[b,root,510,200],[c,null,980,200]]) {
      if(g)service.setFlowWorkGroupMembership({groupId:g.id,entityType:"investigation_node",entityId:n.id},actor);
      service.setBoardPosition(cp.id,{entityType:"investigation_node",entityId:n.id,x,y},actor);
    }
    const aItems=Array.from({length:5},(_,i)=>service.createInvestigationItem({nodeId:a.id,title:"Item "+i},actor));
    const bi=service.createInvestigationItem({nodeId:b.id,title:"Direct item"},actor);
    const ci=service.createInvestigationItem({nodeId:c.id,title:"Outside item"},actor);
    for(const [item,target,kind] of [[aItems[0],c,"call"],[aItems[4],c,"write"],[bi,c,"call"],[ci,a,"call"],[aItems[1],b,"call"]])service.createInvestigationItemLink({fromItemId:item.id,toNodeId:target.id,label:kind,kind},actor);
    const t=service.createTask({projectId:cp.id,title:"Completed task",status:"done"},actor);
    service.setFlowWorkGroupMembership({groupId:child.id,entityType:"task",entityId:t.id},actor);
    const beforeCollapse=service.getInvestigationGraph(cp.id);
    const fullBefore=await measureFlowView(cp.id,{viewportWidth:1440});
    service.updateFlowWorkGroup(child.id,{collapsed:true},actor);
    service.updateFlowWorkGroup(root.id,{collapsed:true},actor);
    await cdp.eval(`(async()=>{state.projectId=${JSON.stringify(cp.id)};await loadBoard();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));})()`);
    const collapsed=await cdp.eval(`(()=>{
      const cards=[...document.querySelectorAll("#investigation-nodes > .investigation-node")];
      const groups=[...document.querySelectorAll("#investigation-groups > .flow-work-group")];
      const edges=[...document.querySelectorAll(".flow-aggregate-edge")].map(e=>({from:e.dataset.flowFrom,to:e.dataset.flowTo,count:Number(e.dataset.count),d:e.getAttribute("d")}));
      return {visibleCards:cards.filter(e=>getComputedStyle(e).visibility==="visible").map(e=>e.dataset.entityId),hiddenCards:cards.filter(e=>e.inert&&getComputedStyle(e).visibility==="hidden").map(e=>e.dataset.entityId),
        visibleGroups:groups.filter(e=>!e.inert).map(e=>e.dataset.flowWorkGroupId),summary:groups.find(e=>!e.inert).querySelector(".investigation-group-summary").textContent,edges,
        edgeCount:document.querySelectorAll("path.investigation-flow-line").length,labels:[...document.querySelectorAll(".flow-aggregate-label")].map(e=>e.textContent)};
    })()`);
    assert.deepEqual(collapsed.visibleCards,[c.id]);
    assert.deepEqual(new Set(collapsed.hiddenCards),new Set([a.id,b.id]));
    assert.deepEqual(collapsed.visibleGroups,[root.id]);
    assert.match(collapsed.summary,/2 cards · in 1 · out 3/);
    assert.match(collapsed.summary,/1\/1 done/);
    assert.equal(collapsed.edgeCount,2);
    assert.deepEqual(collapsed.edges.map(e=>[e.from,e.to,e.count]),[[`flow_work_group:${root.id}`,`investigation_node:${c.id}`,3],[`investigation_node:${c.id}`,`flow_work_group:${root.id}`,1]]);
    assert.notEqual(collapsed.edges[0].d,collapsed.edges[1].d);
    assert.deepEqual(collapsed.labels,["→ 3","→ 1"]);
    const canonical=await measureFlowView(cp.id,{viewportWidth:1440});
    assert.deepEqual(canonical.cards,fullBefore.cards,"collapsed cards retain canonical geometry");
    assert.equal(canonical.groups.length,2);
    const canonicalScene=flowLayoutScene(cp.id,service.getInvestigationGraph(cp.id));
    assert.equal(withMeasuredFlowGeometry(canonicalScene,canonical).elements.length,5);
    const snap=await call("questboard_capture_flow_view",{projectId:cp.id,viewportWidth:1440,viewportHeight:900});
    assert.deepEqual(snap.cards.map(e=>e.entityId),[c.id]);
    assert.deepEqual(snap.groups.map(e=>e.entityId),[root.id]);
    service.updateFlowWorkGroup(root.id,{collapsed:false},actor);
    await cdp.eval("loadBoard()");
    await cdp.wait("document.querySelectorAll('.flow-hidden-by-collapse.investigation-node').length===1","expand outer, retain inner collapse");
    service.updateFlowWorkGroup(child.id,{collapsed:false},actor);
    await cdp.eval("loadBoard()");
    await cdp.wait("document.querySelectorAll('.flow-hidden-by-collapse').length===0 && document.querySelectorAll('path.investigation-flow-line').length===5","restore all five original connections including fifth item");
    assert.deepEqual(service.getInvestigationGraph(cp.id).positions,beforeCollapse.positions);
    assert.deepEqual(service.getInvestigationGraph(cp.id).itemLinks,beforeCollapse.itemLinks);
    console.log("FLOW_NESTED_COLLAPSE="+JSON.stringify({hiddenCards:2,hiddenGroups:1,bundles:[3,1],internalHidden:1,expandedEdges:5,canonicalCards:canonical.cards.length,captureCards:snap.cards.length,positionsUnchanged:true}));
    // Exercise automatic detail levels on the same complete graph, not the
    // explicit full-detail mode used by the canonical geometry fixtures.
    await cdp.eval("state.flowDetailOverride=null;state.flowZoomPreset='50,100';state.flowEditMode=false;setInvestigationZoom(0.4);refreshFlowDetail()");
    const overview=await cdp.eval(`(()=>{
      const canvas=document.querySelector("#investigation-canvas");
      const visible=[...document.querySelectorAll(".investigation-node")].filter(e=>!e.inert);
      const groups=[...document.querySelectorAll(".flow-work-group")].filter(e=>!e.inert);
      const paths=[...document.querySelectorAll(".flow-aggregate-edge")];
      window.semanticPresentation=state.flowPresentation;
      return {detail:canvas.dataset.flowDetail,cards:visible.map(e=>e.dataset.entityId),groups:groups.map(e=>e.dataset.flowWorkGroupId),counts:paths.map(e=>Number(e.dataset.count)),kinds:paths.map(e=>e.dataset.kinds),labelFont:parseFloat(getComputedStyle(document.querySelector(".flow-aggregate-label")).fontSize)*state.investigationZoom,titleFont:parseFloat(getComputedStyle(groups[0].querySelector(".investigation-group-title")).fontSize)*state.investigationZoom};
    })()`);
    assert.equal(overview.detail,"overview");
    assert.deepEqual(overview.cards,[c.id]);
    assert.deepEqual(overview.groups,[root.id]);
    assert.deepEqual(overview.counts,[3,1]);
    assert.deepEqual(overview.kinds,["call 2 · write 1","call 1"]);
    assert.ok(overview.labelFont>=11 && overview.titleFont>=11);
    assert.equal(await cdp.eval("setInvestigationZoom(0.45);state.flowPresentation===window.semanticPresentation"),true,"zoom inside one tier must not rebuild projection");
    await cdp.eval("setInvestigationZoom(0.75)");
    const compact=await cdp.eval(`(()=>({
      detail:document.querySelector("#investigation-canvas").dataset.flowDetail,
      cards:[...document.querySelectorAll(".investigation-node")].filter(e=>!e.inert).length,
      compact:[...document.querySelectorAll(".flow-compact-card .investigation-item-list")].every(e=>getComputedStyle(e).display==="none"),
      edges:document.querySelectorAll(".flow-aggregate-edge").length
    }))()`);
    assert.deepEqual(compact,{detail:"cards",cards:3,compact:true,edges:4});
    await cdp.eval("setInvestigationZoom(0.4);clearInvestigationSelection();state.investigationPan={x:100,y:160};applyInvestigationViewport()");
    const hit=await cdp.eval(`(()=>{const label=document.querySelector(".flow-aggregate-label");const r=label.getBoundingClientRect();for(let y=r.top+1;y<r.bottom;y+=2)for(let x=r.left+1;x<r.right;x+=2)if(document.elementFromPoint(x,y)===label)return {x,y};return null})()`);
    assert.ok(hit,"bundle label must be pointer-accessible");
    await cdp.call("Input.dispatchMouseEvent",{type:"mousePressed",x:hit.x,y:hit.y,button:"left",clickCount:1});
    await cdp.call("Input.dispatchMouseEvent",{type:"mouseReleased",x:hit.x,y:hit.y,button:"left",clickCount:1});
    assert.equal(await cdp.eval("document.querySelectorAll('.flow-bundle-pair').length"),2);
    await cdp.eval(`document.querySelector('[data-flow-bundle-card="investigation_node:${a.id}"]').click()`);
    assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),a.id);
    assert.equal(await cdp.eval("document.querySelector('#investigation-canvas').dataset.flowDetail"),"full");
    assert.equal(await cdp.eval("document.querySelectorAll('path.investigation-flow-line').length"),5);
    await cdp.eval("setInvestigationZoom(0.55);document.getElementById('flow-zoom-detail').value='65,125';document.getElementById('flow-zoom-detail').dispatchEvent(new Event('change'))");
    assert.equal(await cdp.eval("state.flowPresentation.detail"),"overview");
    assert.deepEqual((await measureFlowView(cp.id,{viewportWidth:1440})).cards,fullBefore.cards);
    assert.deepEqual(service.getInvestigationGraph(cp.id).positions,beforeCollapse.positions);
    const other=service.createFlowWorkGroup({projectId:cp.id,title:"Other root",goal:"Receive the data",x:960,y:90,width:400,height:500},actor);
    service.setFlowWorkGroupMembership({groupId:other.id,entityType:"investigation_node",entityId:c.id},actor);
    await cdp.eval("loadBoard()");
    await cdp.wait("document.querySelectorAll('.flow-overview-group:not(.flow-hidden-by-collapse)').length===2","root summaries");
    const groupEdges=await cdp.eval(`[...document.querySelectorAll(".flow-aggregate-edge")].map(e=>({from:e.dataset.flowFrom,to:e.dataset.flowTo,kinds:e.dataset.kinds,count:Number(e.dataset.count),width:Number(e.style.strokeWidth)}))`);
    assert.deepEqual(groupEdges.map(e=>[e.from,e.to,e.kinds,e.count]),[[`flow_work_group:${root.id}`,`flow_work_group:${other.id}`,"call 2 · write 1",3],[`flow_work_group:${other.id}`,`flow_work_group:${root.id}`,"call 1",1]]);
    assert.ok(groupEdges[0].width>groupEdges[1].width);
    console.log("FLOW_SEMANTIC_ZOOM="+JSON.stringify({overview,compact,groupEdges,thresholdChange:true,realPointerClick:true,cardNavigation:true,canonicalUnchanged:true}));
    service.updateFlowWorkGroup(root.id,{collapsed:true},actor);
    service.updateFlowWorkGroup(child.id,{collapsed:true},actor);
    const drillGraphBefore=service.getInvestigationGraph(cp.id);
    const drillGeometryBefore=await measureFlowView(cp.id,{viewportWidth:1440});
    await cdp.eval("loadBoard()");
    await cdp.wait("state.flowPresentation?.detail==='overview'","drill overview ready");
    await cdp.eval("clearInvestigationSelection();setInvestigationZoom(0.4);state.investigationPan={x:110,y:150};applyInvestigationViewport();persistInvestigationViewport()");
    const view=()=>cdp.eval("({zoom:state.investigationZoom,pan:{...state.investigationPan}})");
    const baseView=await view();
    const groupHit=await cdp.eval(`(()=>{const head=document.querySelector('[data-flow-work-group-id="${root.id}"] .investigation-group-head');const r=head.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,hit:head.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))}})()`);
    assert.ok(groupHit.hit,"overview group must be pointer accessible");
    for(const count of [1,2]){
      await cdp.call("Input.dispatchMouseEvent",{type:"mousePressed",x:groupHit.x,y:groupHit.y,button:"left",clickCount:count});
      await cdp.call("Input.dispatchMouseEvent",{type:"mouseReleased",x:groupHit.x,y:groupHit.y,button:"left",clickCount:count});
    }
    assert.deepEqual(await cdp.eval("state.flowDrillStack.map(e=>e.groupId)"),[root.id]);
    assert.equal(await cdp.eval("state.flowPresentation.detail"),"full");
    const parentView=await view();
    assert.ok(parentView.zoom>baseView.zoom,"group fit must increase zoom for this fixture");
    assert.equal(await cdp.eval(`document.querySelector('[data-flow-work-group-id="${root.id}"]').classList.contains('collapsed')`),false);
    assert.equal(await cdp.eval(`document.querySelector('[data-flow-work-group-id="${child.id}"]').classList.contains('collapsed')`),true);
    await cdp.eval("document.querySelector('.flow-drill-isolate').click()");
    const boundary=await cdp.eval(`[...document.querySelectorAll('.flow-boundary-link')].map(e=>({direction:e.dataset.direction,count:Number(e.dataset.count),text:e.textContent}))`);
    assert.deepEqual(boundary.map(e=>[e.direction,e.count]),[["outgoing",3],["incoming",1]]);
    assert.ok(boundary.every(e=>e.text.includes("Other root")));
    assert.equal(await cdp.eval(`document.querySelector('[data-entity-id="${c.id}"]').inert`),true);
    assert.equal(await cdp.eval(`document.querySelector('[data-flow-work-group-id="${other.id}"]').inert`),true);
    await cdp.eval("document.querySelector('.flow-boundary-link').click()");
    assert.equal(await cdp.eval("document.querySelectorAll('.flow-bundle-pair').length"),2);
    await cdp.eval(`document.querySelector('[data-flow-work-group-id="${child.id}"] .investigation-group-head').click()`);
    await cdp.eval("[...document.querySelectorAll('#investigation-inspector-body button')].find(e=>e.textContent==='Enter group').click()");
    assert.deepEqual(await cdp.eval("state.flowDrillStack.map(e=>e.groupId)"),[root.id,child.id]);
    assert.equal(await cdp.eval(`document.querySelector('[data-entity-id="${a.id}"]').inert`),false);
    assert.equal(await cdp.eval(`document.querySelector('[data-entity-id="${b.id}"]').inert`),true);
    const crumbs=await cdp.eval("[...document.querySelectorAll('.flow-drill-crumb')].map(e=>e.textContent)");
    assert.deepEqual(crumbs,["All Flow","Outer","Inner"]);
    await cdp.call("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
    await cdp.call("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
    assert.deepEqual(await cdp.eval("state.flowDrillStack.map(e=>e.groupId)"),[root.id]);
    assert.deepEqual(await view(),parentView);
    assert.equal(await cdp.eval("state.flowIsolated"),true);
    await cdp.eval("document.querySelector('[data-flow-drill-depth=\"0\"]').click()");
    assert.deepEqual(await view(),baseView);
    assert.equal(await cdp.eval("state.flowDrillStack.length"),0);
    assert.equal(await cdp.eval("state.flowPresentation.detail"),"overview");
    assert.deepEqual(await measureFlowView(cp.id,{viewportWidth:1440}),drillGeometryBefore);
    assert.deepEqual(service.getInvestigationGraph(cp.id),drillGraphBefore);
    console.log("FLOW_DRILL_DOWN="+JSON.stringify({baseView,parentView,boundary,crumbs,escapeRestored:true,rootRestored:true,canonicalUnchanged:true,collapsedPreserved:true}));
    await cdp.eval(`enterFlowGroup(${JSON.stringify(root.id)});document.querySelector('.flow-drill-isolate').click();state.flowTraceDepth=1;selectInvestigationNode(${JSON.stringify(b.id)})`);
    const projectedTrace=await cdp.eval(`(()=>{
      const shell=document.querySelector('[data-flow-work-group-id="${child.id}"]');
      return {relatedCollapsed:shell.classList.contains('flow-trace-related')&&!shell.inert,
        boundary:[...document.querySelectorAll('.flow-boundary-link')].map(e=>({direction:e.dataset.direction,count:Number(e.dataset.count),dim:e.classList.contains('flow-trace-dim'),opacity:Number(getComputedStyle(e).opacity)}))};
    })()`);
    assert.equal(projectedTrace.relatedCollapsed,true);
    assert.deepEqual(projectedTrace.boundary.map(e=>[e.direction,e.count,e.dim]),[["outgoing",3,false],["incoming",1,true]]);
    assert.ok(projectedTrace.boundary[1].opacity<projectedTrace.boundary[0].opacity);
    await cdp.eval("leaveFlowGroup(0)");
    assert.equal(await cdp.eval("document.querySelectorAll('.flow-trace-dim,.flow-trace-related').length"),0);
    assert.deepEqual(service.getInvestigationGraph(cp.id),drillGraphBefore);
    console.log("FLOW_PROJECTED_TRACE="+JSON.stringify(projectedTrace));
    // Directional traversal must not turn around at an upstream neighbor.
    const traceProject=service.createProject({name:"Directed trace cycle fixture"},actor);
    const traceNodes={};
    for(const [index,title] of ["A","B","C","U","D","E"].entries()){
      const n=service.createInvestigationNode({projectId:traceProject.id,title},actor);
      service.setBoardPosition(traceProject.id,{entityType:"investigation_node",entityId:n.id,x:60+(index%3)*420,y:100+Math.floor(index/3)*340},actor);
      traceNodes[title]=n;
    }
    for(const [from,to] of [["U","A"],["A","B"],["B","C"],["C","A"],["U","D"],["E","U"],["B","A"]]){
      const item=service.createInvestigationItem({nodeId:traceNodes[from].id,title:from+" to "+to},actor);
      service.createInvestigationItemLink({fromItemId:item.id,toNodeId:traceNodes[to].id,kind:"call"},actor);
    }
    const traceBefore=service.getInvestigationGraph(traceProject.id);
    const traceGeometry=await measureFlowView(traceProject.id,{viewportWidth:1440});
    await cdp.eval(`state.projectId=${JSON.stringify(traceProject.id)};loadBoard()`);
    await cdp.wait("state.flowPresentation?.raw.length===7","trace fixture ready");
    await cdp.eval("state.flowZoomPreset='50,100';setInvestigationZoom(1);state.flowTraceDepth=1");
    await cdp.eval(`document.querySelector('[data-entity-id="${traceNodes.A.id}"]').click()`);
    const traceView=()=>cdp.eval(`(()=>{
      const lists={};
      for(const list of document.querySelectorAll('.flow-trace-list'))lists[list.dataset.flowTraceDirection]=[...list.querySelectorAll('[data-flow-trace-target]')].map(b=>[flowEntityTitle(b.dataset.flowTraceTarget),Number(b.dataset.hops)]);
      return {lists,dimCards:[...document.querySelectorAll('.investigation-node.flow-trace-dim')].map(c=>flowEntityTitle(boardNodeKey(c.dataset.entityType,c.dataset.entityId))).sort(),
      dimEdges:[...document.querySelectorAll('path.flow-trace-dim')].map(e=>flowEntityTitle(e.dataset.flowFrom)+'>'+flowEntityTitle(e.dataset.flowTo)).sort(),
      both:[...document.querySelectorAll('path.flow-trace-incoming.flow-trace-outgoing')].map(e=>flowEntityTitle(e.dataset.flowFrom)+'>'+flowEntityTitle(e.dataset.flowTo)).sort()};
    })()`);
    const one=await traceView();
    assert.deepEqual(one.lists,{incoming:[["U",1],["C",1],["B",1]],outgoing:[["B",1]]});
    assert.deepEqual(one.dimCards,["D","E"]);
    assert.deepEqual(one.dimEdges,["B>C","E>U","U>D"]);
    await cdp.eval("const depth=document.querySelector('.flow-trace-depth select');depth.value='2';depth.dispatchEvent(new Event('change'))");
    const two=await traceView();
    assert.deepEqual(two.lists,{incoming:[["U",1],["C",1],["B",1],["E",2]],outgoing:[["B",1],["C",2]]});
    assert.deepEqual(two.dimCards,["D"]);
    assert.deepEqual(two.dimEdges,["U>D"]);
    assert.ok(two.both.includes("A>B"));
    assert.ok(two.both.includes("B>A"));
    await cdp.eval("document.querySelector('.flow-trace-list[data-flow-trace-direction=outgoing] [data-hops=\"2\"]').click()");
    assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),traceNodes.C.id);
    await cdp.eval("const off=document.querySelector('.flow-trace-depth select');off.value='0';off.dispatchEvent(new Event('change'))");
    assert.equal(await cdp.eval("document.querySelectorAll('.flow-trace-dim').length"),0);
    await cdp.eval("clearInvestigationSelection()");
    assert.equal(await cdp.eval("document.querySelectorAll('.flow-trace-related,.flow-trace-incoming,.flow-trace-outgoing').length"),0);
    assert.deepEqual(service.getInvestigationGraph(traceProject.id),traceBefore);
    assert.deepEqual(await measureFlowView(traceProject.id,{viewportWidth:1440}),traceGeometry);
    console.log("FLOW_DIRECTED_TRACE="+JSON.stringify({one,two,cardNavigation:true,offRestored:true,canonicalUnchanged:true}));
    // Temporary folding, root-only fit, progress and minimap navigation.
    service.createTask({projectId:cp.id,title:"Planned fixture",status:"planned"},actor);
    const activeTask=service.createTask({projectId:cp.id,title:"Active fixture",status:"in_progress"},actor);
    const plannedTask=service.getInvestigationGraph(cp.id).tasks.find(t=>t.title==="Planned fixture");
    service.setFlowWorkGroupMembership({groupId:root.id,entityType:"task",entityId:plannedTask.id},actor);
    service.setFlowWorkGroupMembership({groupId:child.id,entityType:"task",entityId:activeTask.id},actor);
    const distant=service.createInvestigationNode({projectId:cp.id,title:"Distant ungrouped card"},actor);
    service.setBoardPosition(cp.id,{entityType:"investigation_node",entityId:distant.id,x:3300,y:300},actor);
    const navigationBefore=service.getInvestigationGraph(cp.id);
    const navigationGeometry=await measureFlowView(cp.id,{viewportWidth:1440});
    await cdp.eval(`state.projectId=${JSON.stringify(cp.id)};loadBoard()`);
    await cdp.wait("state.flowPresentation?.representatives.size===4","navigation fixture ready");
    await cdp.eval("clearInvestigationSelection();state.flowDetailOverride=null;state.flowZoomPreset='50,100';setInvestigationZoom(1)");
    const fold=async value=>cdp.eval(`(()=>{const s=document.getElementById('flow-fold-depth');s.value=${JSON.stringify(value)};s.dispatchEvent(new Event('change'));return {folded:state.flowPresentation.folded.size,visible:[...document.querySelectorAll('.investigation-node')].filter(c=>!c.inert).length};})()`);
    assert.deepEqual(await fold("expanded"),{folded:0,visible:4});
    assert.deepEqual(await fold("2"),{folded:1,visible:3});
    assert.deepEqual(await fold("1"),{folded:3,visible:1});
    const progress=await cdp.eval(`[...document.querySelector('[data-flow-work-group-id="${root.id}"] .flow-group-progress-bar').children].map(e=>Number(e.dataset.count))`);
    assert.deepEqual(progress,[1,1,1]);
    assert.deepEqual(await fold("saved"),{folded:2,visible:2});
    await fold("expanded");
    await cdp.eval("document.getElementById('investigation-edit-mode').click()");
    assert.equal(await cdp.eval("state.flowPresentation.folded.size"),2);
    await cdp.eval("document.getElementById('investigation-edit-mode').click()");
    assert.equal(await cdp.eval("state.flowPresentation.folded.size"),0);
    await cdp.eval("document.getElementById('investigation-fit').click()");
    const allView=await view();
    await cdp.eval("document.getElementById('flow-fit-roots').click()");
    const rootsView=await view();
    assert.ok(rootsView.zoom>allView.zoom,"root fit excludes distant ungrouped card");
    const mapInfo=await cdp.eval(`(()=>{const m=document.getElementById('flow-minimap');const rect=m.getBoundingClientRect();window.minimapViewport=state.flowMiniMap.viewport;window.minimapFirst=m.firstElementChild;return {x:rect.left,y:rect.top,w:rect.width,h:rect.height,visible:!m.classList.contains('hidden'),groups:m.querySelectorAll('.flow-minimap-group').length};})()`);
    assert.ok(mapInfo.visible&&mapInfo.groups>=2);
    const clickX=mapInfo.x+mapInfo.w*.35,clickY=mapInfo.y+mapInfo.h*.45;
    await cdp.call("Input.dispatchMouseEvent",{type:"mousePressed",x:clickX,y:clickY,button:"left",clickCount:1});
    await cdp.call("Input.dispatchMouseEvent",{type:"mouseReleased",x:clickX,y:clickY,button:"left",clickCount:1});
    const clickedView=await view();
    assert.notDeepEqual(clickedView.pan,rootsView.pan);
    assert.equal(clickedView.zoom,rootsView.zoom);
    await cdp.call("Input.dispatchMouseEvent",{type:"mousePressed",x:clickX,y:clickY,button:"left",clickCount:1});
    await cdp.call("Input.dispatchMouseEvent",{type:"mouseMoved",x:mapInfo.x+mapInfo.w*.75,y:clickY,button:"left",buttons:1});
    await cdp.call("Input.dispatchMouseEvent",{type:"mouseReleased",x:mapInfo.x+mapInfo.w*.75,y:clickY,button:"left",clickCount:1});
    const draggedView=await view();
    assert.ok(draggedView.pan.x<clickedView.pan.x);
    assert.equal(await cdp.eval("state.flowMiniMap.viewport===window.minimapViewport&&document.getElementById('flow-minimap').firstElementChild===window.minimapFirst"),true);
    assert.deepEqual(service.getInvestigationGraph(cp.id),navigationBefore);
    assert.deepEqual(await measureFlowView(cp.id,{viewportWidth:1440}),navigationGeometry);
    console.log("FLOW_NAVIGATION_TOOLS="+JSON.stringify({progress,allZoom:allView.zoom,rootsZoom:rootsView.zoom,clickPan:clickedView.pan,dragPan:draggedView.pan,stableMiniMap:true,canonicalUnchanged:true}));
    const parity=[];
    const ids=values=>values.map(e=>e.entityId).sort();
    const edgeSignature=values=>values.map(e=>JSON.stringify([e.from,e.to,e.count,Object.entries(e.kinds).sort(),e.aggregate])).sort();
    for (const folded of [true,false]) {
      service.updateFlowWorkGroup(root.id,{collapsed:folded},actor);
      service.updateFlowWorkGroup(child.id,{collapsed:folded},actor);
      const graph=service.getInvestigationGraph(cp.id);
      const expectedGeometry=await measureFlowView(cp.id,{viewportWidth:1440});
      for(const detail of ["overview","cards","full"]){
        const captured=await call("questboard_capture_flow_view",{projectId:cp.id,viewportWidth:1440,viewportHeight:900,detail});
        const svg=await call("questboard_generate_flow_image",{projectId:cp.id,format:"svg",width:1440,height:900,detail});
        assert.equal(captured.detail,detail);
        assert.equal(svg.detail,detail);
        assert.deepEqual(ids(captured.cards),ids(svg.cards));
        assert.deepEqual(ids(captured.groups),ids(svg.groups));
        assert.deepEqual(edgeSignature(captured.connections),edgeSignature(svg.connections));
        assert.equal(captured.cards.length,detail==="overview"?1:folded?2:4);
        assert.equal(captured.groups.length,detail==="overview"||folded?2:3);
        assert.equal(captured.connections.reduce((n,e)=>n+e.count,0),detail==="overview"||folded?4:5);
        if(detail!=="full") assert.ok(svg.cards.every(c=>c.itemLineCounts.length===0));
        parity.push({folded,detail,cards:captured.cards.length,groups:captured.groups.length,edges:captured.connections.length});
      }
      assert.deepEqual(await measureFlowView(cp.id,{viewportWidth:1440}),expectedGeometry);
      assert.deepEqual(service.getInvestigationGraph(cp.id),graph);
    }
    const generatedPng=await call("questboard_generate_flow_image",{projectId:cp.id,format:"png",width:1440,height:900,detail:"overview"});
    assert.equal(generatedPng.detail,"overview");
    assert.equal(generatedPng.cards.length,1);
    assert.equal(generatedPng.connections.length,2);
    console.log("FLOW_MCP_DETAIL_PARITY="+JSON.stringify({parity,png:true,canonicalUnchanged:true}));
    // Review regressions: a distant visible node and a distant hidden member
    // must not be clipped or inflate the saved-fold image dimensions.
    const large=service.createProject({name:"Large Flow review fixture"},actor);
    const left=service.createFlowWorkGroup({projectId:large.id,title:"Left root",x:40,y:90,width:800,height:500},actor);
    const inner=service.createFlowWorkGroup({projectId:large.id,parentGroupId:left.id,title:"Inner",x:60,y:160,width:400,height:350},actor);
    const right=service.createFlowWorkGroup({projectId:large.id,title:"Right root",x:10000,y:90,width:800,height:500},actor);
    const hidden=service.createInvestigationNode({projectId:large.id,title:"Hidden target"},actor);
    const outside=service.createInvestigationNode({projectId:large.id,title:"Distant visible"},actor);
    service.setFlowWorkGroupMembership({groupId:inner.id,entityType:"investigation_node",entityId:hidden.id},actor);
    service.setFlowWorkGroupMembership({groupId:right.id,entityType:"investigation_node",entityId:outside.id},actor);
    service.setBoardPosition(large.id,{entityType:"investigation_node",entityId:hidden.id,x:120,y:240},actor);
    service.setBoardPosition(large.id,{entityType:"investigation_node",entityId:outside.id,x:10100,y:240},actor);
    const sourceItem=service.createInvestigationItem({nodeId:outside.id,title:"Link to hidden"},actor);
    service.createInvestigationItemLink({fromItemId:sourceItem.id,toNodeId:hidden.id,kind:"call"},actor);
    service.updateFlowWorkGroup(left.id,{collapsed:true},actor);
    service.updateFlowWorkGroup(inner.id,{collapsed:true},actor);
    const largeBefore=service.getInvestigationGraph(large.id);
    const largeGeometry=await measureFlowView(large.id,{viewportWidth:1440});
    await cdp.eval(`state.projectId=${JSON.stringify(large.id)};loadBoard()`);
    await cdp.wait("state.flowPresentation?.representatives.size===2","large review fixture");
    await cdp.eval("clearInvestigationSelection();state.flowZoomPreset='50,100';setInvestigationZoom(1);document.getElementById('investigation-fit').click()");
    const checkFit=()=>cdp.eval(`(()=>{const board=document.getElementById('investigation-board').getBoundingClientRect();const groups=[...document.querySelectorAll('.flow-work-group')].filter(e=>!e.inert);return {zoom:state.investigationZoom,inside:groups.every(e=>{const r=e.getBoundingClientRect();return r.left>=board.left-1&&r.right<=board.right+1&&r.top>=board.top-1&&r.bottom<=board.bottom+1}),persisted:loadInvestigationZoom()};})()`);
    const largeFit=await checkFit();
    assert.ok(largeFit.zoom<.15&&largeFit.inside);
    assert.equal(largeFit.persisted,largeFit.zoom);
    await cdp.eval("document.getElementById('flow-fit-roots').click()");
    const rootFit=await checkFit();
    assert.ok(rootFit.zoom<.15&&rootFit.inside);
    await cdp.eval("document.querySelector('.flow-aggregate-edge').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))");
    await cdp.eval(`document.querySelector('[data-flow-bundle-card="investigation_node:${hidden.id}"]').click()`);
    const jump=await cdp.eval(`({selected:state.selectedInvestigationNodeId,visible:!document.querySelector('[data-entity-id="${hidden.id}"]').inert,stack:state.flowDrillStack.map(e=>e.groupId),zoom:state.investigationZoom})`);
    assert.equal(jump.selected,hidden.id);
    assert.ok(jump.visible&&jump.zoom>=1);
    assert.deepEqual(jump.stack,[left.id,inner.id]);
    await cdp.eval("leaveFlowGroup(0)");
    assert.deepEqual(service.getInvestigationGraph(large.id),largeBefore);
    assert.deepEqual(await measureFlowView(large.id,{viewportWidth:1440}),largeGeometry);
    const largeSvg=await call("questboard_generate_flow_image",{projectId:large.id,format:"svg",detail:"full",width:640,height:480});
    const largePng=await call("questboard_generate_flow_image",{projectId:large.id,format:"png",detail:"full",width:640,height:480});
    assert.equal(largeSvg.cards.length,1);
    assert.deepEqual(largeSvg.cards,largePng.cards);
    assert.deepEqual(edgeSignature(largeSvg.connections),edgeSignature(largePng.connections));
    console.log("FLOW_REVIEW_REGRESSIONS="+JSON.stringify({largeFit,rootFit,jumpVisible:jump.visible,jumpDepth:jump.stack.length,canonicalUnchanged:true,png:true}));
    // Map mode: different group widths, three nested levels, a saved fold,
    // mixed representatives and independent card-detail hysteresis.
    const mapProject=service.createProject({name:"Map LOD fixture"},actor);
    const mapRoot=service.createFlowWorkGroup({projectId:mapProject.id,title:"Region",x:40,y:90,width:1200,height:700},actor);
    const mapChild=service.createFlowWorkGroup({projectId:mapProject.id,parentGroupId:mapRoot.id,title:"City",x:90,y:160,width:700,height:520},actor);
    const mapLeaf=service.createFlowWorkGroup({projectId:mapProject.id,parentGroupId:mapChild.id,title:"District",x:140,y:230,width:350,height:380},actor);
    const mapOther=service.createFlowWorkGroup({projectId:mapProject.id,title:"Small region",x:1340,y:90,width:400,height:500},actor);
    const mapFold=service.createFlowWorkGroup({projectId:mapProject.id,parentGroupId:mapRoot.id,title:"Saved fold",x:830,y:160,width:360,height:420},actor);
    service.updateFlowWorkGroup(mapFold.id,{collapsed:true},actor);
    const mapNodes={};
    for(const [name,group,x,y] of [["A",mapLeaf,150,300],["B",mapOther,1360,200],["C",null,1780,200],["D",mapFold,850,220]]){
      const n=service.createInvestigationNode({projectId:mapProject.id,title:name},actor);
      mapNodes[name]=n;
      if(group)service.setFlowWorkGroupMembership({groupId:group.id,entityType:"investigation_node",entityId:n.id},actor);
      service.setBoardPosition(mapProject.id,{entityType:"investigation_node",entityId:n.id,x,y},actor);
    }
    for(const [from,to,kind] of [["A","B","call"],["A","B","write"],["B","A","call"],["A","D","call"],["C","A","call"]]){
      const item=service.createInvestigationItem({nodeId:mapNodes[from].id,title:from+" to "+to},actor);
      service.createInvestigationItemLink({fromItemId:item.id,toNodeId:mapNodes[to].id,kind},actor);
    }
    const mapBefore=service.getInvestigationGraph(mapProject.id);
    const mapGeometry=await measureFlowView(mapProject.id,{viewportWidth:1440});
    await cdp.eval(`state.flowDetailOverride=null;state.flowZoomPreset='map';state.projectId=${JSON.stringify(mapProject.id)};loadBoard()`);
    await cdp.wait("state.flowPresentation?.detail==='map' && state.flowPresentation.representatives.size===4","map fixture ready");
    const mapView=()=>cdp.eval(`(()=>{
      const groups=[...document.querySelectorAll('.flow-work-group')].filter(e=>!e.inert).map(e=>({title:flowWorkGroupById(e.dataset.flowWorkGroupId).title,summary:e.classList.contains('flow-map-summary'),box:[e.offsetLeft,e.offsetTop,e.offsetWidth,e.offsetHeight]}));
      const cards=[...document.querySelectorAll('.investigation-node')].filter(e=>!e.inert).map(e=>[flowEntityTitle(boardNodeKey(e.dataset.entityType,e.dataset.entityId)),e.classList.contains('flow-compact-card')]).sort();
      const edges=state.flowPresentation.edges.map(e=>[flowEntityTitle(e.from),flowEntityTitle(e.to),e.links.length,e.aggregate]);
      return {groups,cards,edges};
    })()`);
    await cdp.eval("clearInvestigationSelection();setInvestigationZoom(.10)");
    const mapFar=await mapView();
    assert.deepEqual(mapFar.groups.map(g=>[g.title,g.summary]),[["Region",true],["Small region",true]]);
    assert.deepEqual(mapFar.cards,[["C",true]]);
    assert.ok(mapFar.edges.some(e=>e[0]==="Region"&&e[1]==="Small region"&&e[2]===2));
    await cdp.eval("setInvestigationZoom(.23);window.mapProjection=state.flowPresentation;window.mapGroupDom=document.querySelector('.flow-work-group')");
    const mapNear=await mapView();
    assert.deepEqual(mapNear.groups.map(g=>[g.title,g.summary]),[["Region",false],["Small region",true],["City",true],["Saved fold",false]]);
    assert.deepEqual(mapNear.groups[0].box,mapFar.groups[0].box);
    assert.ok(mapNear.edges.some(e=>e[0]==="City"&&e[1]==="Small region"&&e[2]===2));
    assert.equal(await cdp.eval("setInvestigationZoom(.21);state.flowPresentation===window.mapProjection&&document.querySelector('.flow-work-group')===window.mapGroupDom"),true);
    assert.equal(await cdp.eval("setInvestigationZoom(.17);state.flowPresentation.summarized.has("+JSON.stringify(mapRoot.id)+")"),true);
    await cdp.eval("setInvestigationZoom(.23);setInvestigationZoom(.40)");
    const mapMiddle=await mapView();
    assert.deepEqual(mapMiddle.groups.map(g=>[g.title,g.summary]),[["Region",false],["Small region",true],["City",false],["Saved fold",false],["District",true]]);
    assert.ok(mapMiddle.edges.some(e=>e[0]==="District"&&e[1]==="Small region"&&e[2]===2));
    await cdp.eval("setInvestigationZoom(.80)");
    const mapCards=await mapView();
    assert.deepEqual(mapCards.cards,[["A",true],["B",true],["C",true]]);
    assert.ok(mapCards.edges.some(e=>e[0]==="A"&&e[1]==="B"&&e[2]===2&&e[3]));
    await cdp.eval("setInvestigationZoom(1.01);window.mapFullProjection=state.flowPresentation");
    const mapFull=await mapView();
    assert.deepEqual(mapFull.cards,[["A",false],["B",false],["C",false]]);
    assert.equal(mapFull.edges.filter(e=>e[0]==="A"&&e[1]==="B"&&!e[3]).length,2);
    assert.equal(await cdp.eval("setInvestigationZoom(.90);state.flowPresentation===window.mapFullProjection"),true);
    await cdp.eval("setInvestigationZoom(.80)");
    assert.deepEqual((await mapView()).cards,mapCards.cards);
    await cdp.eval(`state.flowTraceDepth=1;selectInvestigationNode(${JSON.stringify(mapNodes.A.id)});setInvestigationZoom(.10)`);
    assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),mapNodes.A.id);
    assert.equal(await cdp.eval(`document.querySelector('[data-flow-work-group-id="${mapRoot.id}"]').classList.contains('flow-trace-related')`),true);
    await cdp.eval(`clearInvestigationSelection();enterFlowGroup(${JSON.stringify(mapRoot.id)});setInvestigationZoom(.40)`);
    assert.equal(await cdp.eval("state.flowPresentation.detail"),"map");
    const drillMap=await mapView();
    assert.ok(drillMap.groups.some(g=>g.title==="District"&&g.summary));
    assert.ok(!drillMap.cards.some(c=>c[0]==="A"));
    await cdp.eval("document.querySelector('.flow-drill-isolate').click()");
    assert.ok((await mapView()).groups.every(g=>g.title!=="Small region"));
    assert.ok(await cdp.eval("state.flowPresentation.boundaryEdges.length>0"));
    await cdp.eval("leaveFlowGroup(0)");
    assert.deepEqual(service.getInvestigationGraph(mapProject.id),mapBefore);
    assert.deepEqual(await measureFlowView(mapProject.id,{viewportWidth:1440}),mapGeometry);
    console.log("FLOW_MAP_LOD="+JSON.stringify({far:mapFar,near:mapNear,middle:mapMiddle,cards:mapCards.cards,full:mapFull.cards,drill:drillMap.groups,hysteresis:true,stableProjection:true,tracePreserved:true,canonicalUnchanged:true}));
    await cdp.call("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]});
    await cdp.eval("clearInvestigationSelection();setInvestigationZoom(.10)");
    await cdp.wait("state.flowLodAnimations.size===0 && !document.querySelector('.flow-lod-edge-ghost')","initial LOD animation settled");
    const anchor=await cdp.eval(`(()=>{
      const center=flowViewportCenter(), z=state.investigationZoom, p={...state.investigationPan};
      const world={x:(center.x-p.x)/z,y:(center.y-p.y)/z};
      document.getElementById('investigation-zoom-in').click();
      const enlarged=state.investigationZoom;
      const error=Math.hypot(world.x*enlarged+state.investigationPan.x-center.x,world.y*enlarged+state.investigationPan.y-center.y);
      document.getElementById('investigation-zoom-out').click();
      return {error,enlarged,roundTrip:Math.hypot(state.investigationPan.x-p.x,state.investigationPan.y-p.y),zoom:state.investigationZoom};
    })()`);
    assert.ok(anchor.error<.001&&anchor.roundTrip<.001);
    assert.ok(Math.abs(anchor.enlarged-.12)<1e-8&&Math.abs(anchor.zoom-.10)<1e-8);
    const wheelAnchor=await cdp.eval(`(()=>{
      const r=document.getElementById('investigation-board').getBoundingClientRect();
      const point={x:r.width*.52,y:r.height*.47};
      return {client:{x:r.left+point.x,y:r.top+point.y},point,world:{x:(point.x-state.investigationPan.x)/state.investigationZoom,y:(point.y-state.investigationPan.y)/state.investigationZoom}};
    })()`);
    await cdp.call("Input.dispatchMouseEvent",{type:"mouseWheel",x:wheelAnchor.client.x,y:wheelAnchor.client.y,deltaX:0,deltaY:-120});
    const wheelError=await cdp.eval(`Math.hypot(${wheelAnchor.world.x}*state.investigationZoom+state.investigationPan.x-${wheelAnchor.point.x},${wheelAnchor.world.y}*state.investigationZoom+state.investigationPan.y-${wheelAnchor.point.y})`);
    assert.ok(wheelError<1,"wheel focal point preserved");
    const pinch=await cdp.eval(`(()=>{
      const original=Storage.prototype.setItem;
      let viewportWrites=0;
      Storage.prototype.setItem=function(key,value){
        if(String(key).startsWith('questboard.investigation'))viewportWrites++;
        return original.call(this,key,value);
      };
      try {
        const r=document.getElementById('investigation-board').getBoundingClientRect();
        state.investigationPointers=new Map([[1,{x:r.left+200,y:r.top+240}],[2,{x:r.left+400,y:r.top+240}]]);
        beginInvestigationGesture();
        const world=state.investigationGesture.world;
        for(let i=0;i<3;i++){
          state.investigationPointers.set(1,{x:r.left+180-i*2,y:r.top+260});
          state.investigationPointers.set(2,{x:r.left+440+i*2,y:r.top+260});
          updateInvestigationGesture();
        }
        const error=Math.hypot(world.x*state.investigationZoom+state.investigationPan.x-310,world.y*state.investigationZoom+state.investigationPan.y-260);
        const during=viewportWrites;
        state.investigationPointers.clear();state.investigationGesture=null;
        persistInvestigationViewport();
        const saved=Number(localStorage.getItem('questboard.investigationZoom'))===state.investigationZoom
          && JSON.stringify(JSON.parse(localStorage.getItem('questboard.investigationPan')))===JSON.stringify(state.investigationPan);
        return {error,during,after:viewportWrites,saved};
      } finally { Storage.prototype.setItem=original; }
    })()`);
    assert.ok(pinch.error<.001);
    assert.equal(pinch.during,0,'pinch updates must not synchronously persist viewport');
    assert.equal(pinch.after,3,'one final persistence writes zoom, pan and viewport metadata');
    assert.equal(pinch.saved,true,'the final camera state must survive reload');
    await cdp.eval("setInvestigationZoom(.10)");
    await cdp.wait("state.flowLodAnimations.size===0 && !document.querySelector('.flow-lod-edge-ghost')","before fade test");
    await cdp.eval(`window.stableSmall=flowWorkGroupShell(${JSON.stringify(mapOther.id)});setInvestigationZoom(.23);window.cityShell=flowWorkGroupShell(${JSON.stringify(mapChild.id)})`);
    const appeared=await cdp.eval(`({active:state.flowLodAnimations.has(window.cityShell),visible:!window.cityShell.inert,duration:state.flowLodAnimations.get(window.cityShell)?.effect.getTiming().duration,stable:window.stableSmall===flowWorkGroupShell(${JSON.stringify(mapOther.id)})})`);
    assert.deepEqual(appeared,{active:true,visible:true,duration:180,stable:true});
    await cdp.eval("setInvestigationZoom(.17)");
    const exiting=await cdp.eval(`({inert:window.cityShell.inert,visible:getComputedStyle(window.cityShell).visibility,clickable:getComputedStyle(window.cityShell.querySelector('.investigation-group-head')).pointerEvents,ghost:!!document.querySelector('.flow-lod-edge-ghost'),ghostClickable:document.querySelector('.flow-lod-edge-ghost')?getComputedStyle(document.querySelector('.flow-lod-edge-ghost').firstElementChild).pointerEvents:null})`);
    assert.deepEqual(exiting,{inert:true,visible:"visible",clickable:"none",ghost:true,ghostClickable:"none"});
    await cdp.eval("setInvestigationZoom(.23);setInvestigationZoom(.17);setInvestigationZoom(.23)");
    assert.equal(await cdp.eval(`window.cityShell===flowWorkGroupShell(${JSON.stringify(mapChild.id)})&&!window.cityShell.inert`),true);
    await cdp.wait("state.flowLodAnimations.size===0 && !document.querySelector('.flow-lod-edge-ghost')","rapid reversals settle");
    assert.equal(await cdp.eval("document.querySelectorAll('.flow-lod-exiting').length"),0);
    await cdp.call("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
    await cdp.eval("setInvestigationZoom(.10)");
    assert.equal(await cdp.eval("state.flowLodAnimations.size===0 && !document.querySelector('.flow-lod-edge-ghost') && getComputedStyle(window.cityShell).visibility==='hidden'"),true);
    await cdp.call("Emulation.setEmulatedMedia",{features:[]});
    const rootView=await view();
    await cdp.eval(`enterFlowGroup(${JSON.stringify(mapRoot.id)})`);
    const reserved=await cdp.eval(`(()=>{
      const nav=document.getElementById('flow-drill-navigation').getBoundingClientRect();
      const clip=document.querySelector('.flow-canvas-viewport').getBoundingClientRect();
      const board=document.getElementById('investigation-board').getBoundingClientRect();
      const canvas=document.getElementById('investigation-canvas').getBoundingClientRect();
      return {navBottom:nav.bottom,clipTop:clip.top,originError:Math.abs(canvas.top-board.top-state.investigationPan.y)};
    })()`);
    assert.ok(reserved.clipTop>=reserved.navBottom&&reserved.originError<2,"breadcrumb reserved without coordinate shift");
    await cdp.eval("leaveFlowGroup(0)");
    assert.deepEqual(await view(),rootView);
    assert.deepEqual(service.getInvestigationGraph(mapProject.id),mapBefore);
    assert.deepEqual(await measureFlowView(mapProject.id,{viewportWidth:1440}),mapGeometry);
    console.log("FLOW_MAP_CONTINUITY="+JSON.stringify({anchor,wheelError,pinchError:pinch.error,pinchPersistence:pinch,appeared,exiting,rapidReversal:true,reducedMotion:true,reserved,canonicalUnchanged:true}));
    // Screen-space label sizes, collision priorities, and long titles.
    const labelProject=service.createProject({name:"Map readable label fixture"},actor);
    const labelRoot=service.createFlowWorkGroup({projectId:labelProject.id,title:"Map region",x:40,y:90,width:1100,height:680},actor);
    const labelChild=service.createFlowWorkGroup({projectId:labelProject.id,parentGroupId:labelRoot.id,title:"Nested region",x:40,y:90,width:900,height:540},actor);
    const longTitle="아주 긴 카드 제목과 기술적인 식별자 VeryLongFunctionNameWithoutWhitespace ".repeat(5);
    const longCard=service.createInvestigationNode({projectId:labelProject.id,title:longTitle},actor);
    const rival=service.createInvestigationNode({projectId:labelProject.id,title:"Overlapping rival title"},actor);
    const distantCard=service.createInvestigationNode({projectId:labelProject.id,title:"Independent card"},actor);
    for(const [n,x,y] of [[longCard,80,230],[rival,80,230],[distantCard,460,260]]){
      service.setFlowWorkGroupMembership({groupId:labelChild.id,entityType:"investigation_node",entityId:n.id},actor);
      service.setBoardPosition(labelProject.id,{entityType:"investigation_node",entityId:n.id,x,y},actor);
      service.createInvestigationItem({nodeId:n.id,title:"Readable item with detail"},actor);
    }
    const labelBefore=service.getInvestigationGraph(labelProject.id);
    const labelGeometry=await measureFlowView(labelProject.id,{viewportWidth:1440});
    await cdp.eval(`state.projectId=${JSON.stringify(labelProject.id)};state.flowZoomPreset='map';state.flowDetailOverride=null;loadBoard()`);
    await cdp.wait("state.flowPresentation?.detail==='map'&&state.flowPresentation.representatives.size===3","label project ready");
    const labelsAt=async zoom=>{
      await cdp.eval(`setInvestigationZoom(${zoom});state.investigationPan={x:35,y:65};applyInvestigationViewport()`);
      await cdp.wait("!state.flowMapLabelFrame && state.flowMapLabelCandidates!==null","map labels rendered");
      return cdp.eval(`(()=>{
        const labels=[...document.querySelectorAll('#flow-map-labels .flow-map-label')];
        const bounds=labels.map(e=>e.getBoundingClientRect());
        return {labels:labels.map((e,i)=>({key:e.dataset.flowLabelKey,role:e.dataset.flowLabelRole,text:e.textContent,font:parseFloat(getComputedStyle(e).fontSize),lines:Number(e.style.getPropertyValue('--flow-label-lines')),selected:e.classList.contains('flow-map-label-selected'),rect:[bounds[i].left,bounds[i].top,bounds[i].right,bounds[i].bottom]})),
          overlap:bounds.some((a,i)=>bounds.slice(i+1).some(b=>a.left<b.right-.01&&a.right>b.left+.01&&a.top<b.bottom-.01&&a.bottom>b.top+.01))};
      })()`);
    };
    const labelShots=process.env.QUESTBOARD_UX_REVIEW_SCREENSHOTS==="1"?mkdtempSync(join(tmpdir(),"qb-rev13-labels-")):null;
    const labelShot=async name=>{
      if(!labelShots)return;
      await sleep(220);
      const path=join(labelShots,name+".jpg");
      writeFileSync(path,Buffer.from((await cdp.call("Page.captureScreenshot",{format:"jpeg",quality:84})).data,"base64"));
      console.log("REV13_SCREENSHOT "+path);
    };
    const labelFar=await labelsAt(.10);
    await labelShot("overview");
    assert.ok(labelFar.labels.some(l=>l.role==="group"&&l.text==="Map region"),"far map has a readable root title");
    const labelMid=await labelsAt(.80);
    assert.equal(labelMid.labels.filter(l=>l.role==="card"&&[longCard.id,rival.id].some(id=>l.key.endsWith(id))).length,1,"overlapping card titles suppress one");
    await cdp.eval(`selectInvestigationNode(${JSON.stringify(longCard.id)})`);
    const chosen=await labelsAt(.80);
    const chosenTitle=chosen.labels.find(l=>l.key==="investigation_node:"+longCard.id&&l.role==="card");
    assert.ok(chosenTitle?.selected,"selected title wins label collision");
    assert.equal(chosenTitle.lines,2);
    assert.equal(chosen.labels.some(l=>l.key==="investigation_node:"+rival.id&&l.role==="card"),false);
    const containment=await cdp.eval(`(()=>{
      const label=document.querySelector('.flow-map-label-selected').getBoundingClientRect();
      const card=document.querySelector('[data-entity-id="${longCard.id}"]').getBoundingClientRect();
      return label.left>=card.left&&label.right<=card.right+.01&&label.top>=card.top&&label.bottom<=card.bottom+.01;
    })()`);
    assert.ok(containment,"compact title stays inside its card");
    assert.equal(await cdp.eval(`getComputedStyle(document.querySelector('[data-entity-id="${longCard.id}"] .investigation-node-title')).color`),"rgba(0, 0, 0, 0)");
    await cdp.eval("clearInvestigationSelection()");
    const labelFull=await labelsAt(1.05);
    assert.ok(labelFull.labels.some(l=>l.role==="item"),"full detail displays readable item labels");
    const labelRev13=await labelsAt(1.10);
    const selectedFull=await cdp.eval(`(async()=>{
      selectInvestigationNode(${JSON.stringify(longCard.id)});
      await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
      const label=document.querySelector('.flow-map-label-selected'), card=document.querySelector('[data-entity-id="${longCard.id}"]');
      const r=label?.getBoundingClientRect(), c=card.getBoundingClientRect();
      return {width:r?.width??0,cardWidth:c.width,tooltip:label?.title,inspector:document.getElementById('investigation-inspector').textContent.includes(${JSON.stringify(longTitle.trim())}),inside:!!r&&r.right<=c.right+1};
    })()`);
    assert.ok(selectedFull.width>240&&selectedFull.inside,"detailed title uses available card width");
    assert.equal(selectedFull.tooltip,longTitle.trim());
    assert.ok(selectedFull.inspector,"selected full title remains available");
    await labelShot("detail");
    await cdp.eval("clearInvestigationSelection();state.investigationPan={x:-140,y:65};applyInvestigationViewport()");
    await cdp.wait("!state.flowMapLabelFrame","partially visible group labels ready");
    const clipped=await cdp.eval(`(()=>{
      const label=document.querySelector('[data-flow-label-role="group"][data-flow-label-key="flow_work_group:${labelRoot.id}"]'), shell=flowWorkGroupShell(${JSON.stringify(labelRoot.id)});
      const layer=document.getElementById('flow-map-labels').getBoundingClientRect();
      const r=label?.getBoundingClientRect();
      return {visible:!!r&&r.left>=layer.left&&r.right<=layer.right,anchorOutside:shell.getBoundingClientRect().left<layer.left,text:label?.textContent};
    })()`);
    await labelShot("clipped");
    assert.ok(clipped.anchorOutside&&clipped.visible&&clipped.text==="Map region","visible group retains its name after anchor leaves viewport: "+JSON.stringify(clipped));
    const labelForty=await labelsAt(.40);
    await labelShot("middle");
    for(const result of [labelRev13,labelForty]) {
      assert.ok(result.labels.every(l=>l.font>=11&&l.font<=18&&l.lines<=2));
      assert.equal(result.overlap,false);
    }
    console.log("FLOW_REV13_READABILITY="+JSON.stringify({selectedFull:{...selectedFull,tooltipLength:selectedFull.tooltip.length,tooltip:undefined},clipped,forty:labelForty.labels.map(l=>[l.role,l.font]),canonicalUnchanged:true}));
    for(const result of [labelFar,labelMid,chosen,labelFull]){
      assert.ok(result.labels.length>0);
      assert.ok(result.labels.every(l=>l.font>=11&&l.font<=18));
      assert.equal(result.overlap,false);
    }
    await cdp.eval("window.cachedLabelGeometry=state.flowMapLabelCandidates;state.investigationPan.x+=5;applyInvestigationViewport()");
    await cdp.wait("!state.flowMapLabelFrame","panned label update");
    assert.equal(await cdp.eval("state.flowMapLabelCandidates===window.cachedLabelGeometry"),true);
    await cdp.eval("state.flowZoomPreset='full';refreshFlowDetail()");
    await cdp.wait("document.getElementById('flow-map-labels').children.length===0","legacy full labels restored");
    assert.notEqual(await cdp.eval(`getComputedStyle(document.querySelector('[data-entity-id="${longCard.id}"] .investigation-node-title')).color`),"rgba(0, 0, 0, 0)");
    assert.deepEqual(service.getInvestigationGraph(labelProject.id),labelBefore);
    assert.deepEqual(await measureFlowView(labelProject.id,{viewportWidth:1440}),labelGeometry);
    console.log("FLOW_MAP_LABELS="+JSON.stringify({far:labelFar.labels.map(l=>[l.role,l.font]),mid:labelMid.labels.map(l=>[l.role,l.font]),full:labelFull.labels.map(l=>[l.role,l.font]),selectedLines:chosenTitle.lines,selectedContained:containment,noOverlap:true,cacheReused:true,canonicalUnchanged:true}));
    {
    const roadProject=service.createProject({name:"Local map routes and boundaries"},actor);
    const region=service.createFlowWorkGroup({projectId:roadProject.id,title:"Large parent",x:40,y:90,width:1800,height:1300},actor);
    const district=service.createFlowWorkGroup({projectId:roadProject.id,parentGroupId:region.id,title:"Folded district",x:70,y:160,width:400,height:850},actor);
    const child=service.createInvestigationNode({projectId:roadProject.id,title:"Hidden member"},actor);
    const destination=service.createInvestigationNode({projectId:roadProject.id,title:"Destination"},actor);
    const blocker=service.createInvestigationNode({projectId:roadProject.id,title:"Local obstacle"},actor);
    const far=service.createInvestigationNode({projectId:roadProject.id,title:"Distant unrelated"},actor);
    for(const [n,x,y,g] of [[child,90,240,district],[destination,1150,180,region],[blocker,600,150,region],[far,14500,12000,null]]){
      if(g) service.setFlowWorkGroupMembership({groupId:g.id,entityType:"investigation_node",entityId:n.id},actor);
      service.setBoardPosition(roadProject.id,{entityType:"investigation_node",entityId:n.id,x,y},actor);
    }
    for(const [from,to,kind] of [[child,destination,"call"],[child,destination,"write"],[destination,child,"call"]]){
      const item=service.createInvestigationItem({nodeId:from.id,title:"Link"},actor);
      service.createInvestigationItemLink({fromItemId:item.id,toNodeId:to.id,kind},actor);
    }
    service.updateFlowWorkGroup(district.id,{collapsed:true},actor);
    const roadBefore=service.getInvestigationGraph(roadProject.id);
    const roadGeometry=await measureFlowView(roadProject.id,{viewportWidth:1440});
    await cdp.eval(`state.projectId=${JSON.stringify(roadProject.id)};state.flowZoomPreset='map';state.flowDetailOverride=null;loadBoard()`);
    await cdp.wait("state.flowPresentation?.detail==='map'&&state.flowPresentation.representatives.size===4","map road fixture ready");
    await cdp.eval("clearInvestigationSelection();setInvestigationZoom(.8);state.investigationPan={x:0,y:60};applyInvestigationViewport()");
    const roads=await cdp.eval(`(()=>{
      const paths=[...document.querySelectorAll('#investigation-edges > path.flow-aggregate-edge')];
      const p=state.flowPresentation, r=p.mapBounds.get(${JSON.stringify(region.id)}), shell=flowWorkGroupShell(${JSON.stringify(region.id)});
      const rect=p.mapBounds.get(${JSON.stringify(district.id)});
      const b=document.querySelector('[data-entity-id="${blocker.id}"]'), pos=state.displayPositions.get('investigation_node:'+b.dataset.entityId);
      const obstacle={left:pos.x,top:pos.y,right:pos.x+b.offsetWidth,bottom:pos.y+b.offsetHeight};
      const pathPoints=path=>{const coords=path.getAttribute('d').match(/-?\\d+/g).map(Number);return Array.from({length:coords.length/2},(_,i)=>({x:coords[2*i],y:coords[2*i+1]}))};
      return {bounds:r,shell:[shell.offsetWidth,shell.offsetHeight],fold:rect,paint:parseFloat(getComputedStyle(shell,'::before').height),
        paths:paths.map(path=>({count:Number(path.dataset.count),width:parseFloat(path.style.strokeWidth),vector:path.getAttribute('vector-effect'),tooltip:!!path.querySelector('title'),d:path.getAttribute('d'),local:pathPoints(path).every(p=>p.x<2000&&p.y<1500),clear:orthogonalRouteClear(pathPoints(path),[obstacle])})).sort((a,b)=>a.count-b.count),
        labels:[...document.querySelectorAll('#investigation-edges > text.flow-aggregate-label')].map(e=>e.textContent)};
    })()`);
    assert.deepEqual(roads.shell,[1800,1300]);
    assert.equal(roads.bounds.left,40);
    assert.equal(roads.bounds.top,90);
    assert.ok(roads.bounds.bottom<600&&roads.paint<510,"painted parent shrinks around visible children");
    assert.ok(roads.bounds.right>=1480&&roads.bounds.bottom>=roads.fold.bottom);
    assert.deepEqual(roads.paths.map(p=>p.count),[1,2]);
    assert.ok(roads.paths[1].width>roads.paths[0].width);
    assert.ok(roads.paths.every(p=>p.vector==="non-scaling-stroke"&&p.local&&p.clear));
    assert.ok(roads.paths[0].tooltip&&roads.paths[0].d!==roads.paths[1].d);
    assert.equal(roads.labels.length,1);
    assert.match(roads.labels[0],/^[←→↑↓] 2$/);
    await cdp.eval("setInvestigationZoom(.4);state.investigationPan={x:32,y:140};applyInvestigationViewport()");
    await cdp.wait("!state.flowMapLabelFrame && state.flowMapLabelCandidates!==null","map road labels rendered");
    const roadBadge=await cdp.eval(`(()=>{
      const badge=document.querySelector('.flow-map-label[data-flow-label-role="edge"]');
      if(!badge)return null;
      const source=document.querySelector('#investigation-edges > text.flow-aggregate-label');
      const path=document.querySelector('path[data-flow-edge-index="'+source.dataset.flowEdgeIndex+'"]');
      const r=badge.getBoundingClientRect(),origin=el["investigation-canvas"].getBoundingClientRect(),z=state.investigationZoom;
      const anchor={x:origin.left+Number(source.getAttribute('x'))*z,y:origin.top+Number(source.getAttribute('y'))*z};
      const marker=document.getElementById('flow-map-arrow');
      return {text:badge.textContent,tooltip:badge.title,marker:path.getAttribute('marker-end'),arrowSize:Number(marker.getAttribute('markerWidth'))*z,width:r.width,height:r.height,dx:r.left+r.width/2-anchor.x,dy:r.top+r.height/2-anchor.y,stroke:getComputedStyle(path).stroke};
    })()`);
    assert.ok(roadBadge,"map bundle count badge visible");
    assert.match(roadBadge.text,/^[←→↑↓] 2$/);
    assert.match(roadBadge.tooltip,/call 1 · write 1/);
    assert.ok(roadBadge.width<50&&roadBadge.height===18);
    assert.ok(Math.abs(roadBadge.dy)<.1&&Math.abs(roadBadge.dx)<150,"reciprocal badge stays on its own horizontal corridor");
    assert.equal(roadBadge.marker,"url(#flow-map-arrow)");
    assert.ok(Math.abs(roadBadge.arrowSize-9)<.01);
    await labelShot("roads");
    await cdp.click('.flow-map-label[data-flow-label-role="edge"]');
    assert.ok(await cdp.eval("document.getElementById('investigation-inspector').textContent.includes('call 1 · write 1')"));
    await cdp.eval("clearInvestigationSelection()");
    await cdp.eval(`selectInvestigationNode(${JSON.stringify(child.id)})`);
    assert.ok(await cdp.eval("document.querySelectorAll('#investigation-edges > path.flow-trace-incoming,#investigation-edges > path.flow-trace-outgoing').length===2"));
    await cdp.wait("!state.flowMapLabelFrame","map trace labels rendered");
    assert.ok(await cdp.eval("document.querySelector('.flow-map-label[data-flow-label-role=edge].flow-trace-incoming,.flow-map-label[data-flow-label-role=edge].flow-trace-outgoing')!==null"));
    await labelShot("roads-trace");
    await cdp.eval("setInvestigationZoom(.8)");
    await cdp.eval("clearInvestigationSelection();state.flowFoldDepth='expanded';redrawFlowDrill()");
    const expandedBounds=await cdp.eval(`state.flowPresentation.mapBounds.get(${JSON.stringify(region.id)})`);
    // A visible expanded child can still have a short painted extent; its
    // own world rectangle and the stored original group remain unchanged.
    assert.ok(expandedBounds.bottom>=roads.bounds.top);
    await cdp.eval("state.flowFoldDepth='saved';redrawFlowDrill()");
    assert.deepEqual(await cdp.eval(`state.flowPresentation.mapBounds.get(${JSON.stringify(region.id)})`),roads.bounds);
    assert.deepEqual(service.getInvestigationGraph(roadProject.id),roadBefore);
    assert.deepEqual(await measureFlowView(roadProject.id,{viewportWidth:1440}),roadGeometry);
    console.log("FLOW_MAP_ROADS="+JSON.stringify({roads,expandedBounds,trace:true,canonicalUnchanged:true}));
    console.log("FLOW_REV13_ROADS="+JSON.stringify({roadBadge,click:true,trace:true,canonicalUnchanged:true}));
    }
    {
      const panelProject=service.createProject({name:"Panel coexistence fixture"},actor);
      const src=service.createInvestigationNode({projectId:panelProject.id,title:"Capture and encode"},actor);
      const dst=service.createInvestigationNode({projectId:panelProject.id,title:"Network delivery"},actor);
      service.setBoardPosition(panelProject.id,{entityType:"investigation_node",entityId:src.id,x:860,y:200},actor);
      service.setBoardPosition(panelProject.id,{entityType:"investigation_node",entityId:dst.id,x:60,y:450},actor);
      const i=service.createInvestigationItem({nodeId:src.id,title:"Send frame"},actor);
      for(const kind of ["call","write"])service.createInvestigationItemLink({fromItemId:i.id,toNodeId:dst.id,kind},actor);
      for(let n=0;n<8;n++)service.createInvestigationItem({nodeId:src.id,title:"Verify processing step "+n},actor);
      const before=service.getInvestigationGraph(panelProject.id);
      const geometry=await measureFlowView(panelProject.id,{viewportWidth:1440});
      await cdp.eval(`state.projectId=${JSON.stringify(panelProject.id)};state.flowZoomPreset='map';state.flowDetailOverride=null;loadBoard()`);
      await cdp.wait("state.flowPresentation?.detail==='map'&&state.flowPresentation.representatives.size===2","panel fixture ready");
      await cdp.eval(`clearInvestigationSelection();setInvestigationZoom(1);state.investigationPan={x:0,y:90};applyInvestigationViewport();selectInvestigationNode(${JSON.stringify(src.id)})`);
      const desktop=await cdp.eval(`(()=>{
        const panel=document.getElementById('investigation-inspector'), card=document.querySelector('[data-entity-id="${src.id}"]');
        const r=card.getBoundingClientRect(), p=panel.getBoundingClientRect();
        const row=document.querySelector('[data-inspector-item-id="${i.id}"]');
        return {clear:r.right<=p.left,zoom:state.investigationZoom,count:row.querySelectorAll('.investigation-target-jump').length,details:row.querySelector('.investigation-connection-details').textContent,itemsFirst:!!(row.compareDocumentPosition(panel.querySelector('.flow-trace-section'))&Node.DOCUMENT_POSITION_FOLLOWING),width:p.width};
      })()`);
      assert.ok(desktop.clear&&desktop.zoom===1&&desktop.count===1&&desktop.itemsFirst);
      assert.match(desktop.details,/call 1 · write 1/);
      await labelShot("panel-desktop");
      await cdp.click("#investigation-inspector-toggle");
      assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),src.id);
      assert.equal(await cdp.eval("document.querySelector('#investigation-inspector-toggle').getAttribute('aria-expanded')"),"false");
      assert.equal(await cdp.eval("getComputedStyle(document.querySelector('#investigation-inspector-body')).display"),"none");
      await cdp.click("#investigation-inspector-toggle");
      await cdp.eval("document.querySelector('.investigation-inspector-item-targets .investigation-target-jump').click()");
      assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),dst.id);
      const incoming=await cdp.eval("(()=>{const d=document.querySelector('.investigation-connection-details');d.open=true;return {count:d.querySelectorAll('button').length,text:d.textContent}})()");
      assert.equal(incoming.count,2);
      assert.match(incoming.text,/call 1 · write 1/);
      await cdp.eval("document.querySelector('.investigation-connection-details button').click()");
      assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),src.id);
      assert.equal(await cdp.eval(`document.querySelector('[data-inspector-item-id="${i.id}"]').classList.contains('inspector-focus')`),true);
      await cdp.call("Emulation.setDeviceMetricsOverride",{width:430,height:820,deviceScaleFactor:1,mobile:true});
      await sleep(180);
      await cdp.eval(`clearInvestigationSelection();setInvestigationZoom(.8);state.investigationPan={x:-630,y:220};applyInvestigationViewport();selectInvestigationNode(${JSON.stringify(src.id)})`);
      const mobile=await cdp.eval(`(()=>{
        const p=document.getElementById('investigation-inspector').getBoundingClientRect(),b=el['investigation-board'].getBoundingClientRect(),c=document.querySelector('[data-entity-id="${src.id}"]').getBoundingClientRect(),v=flowEffectiveViewport();
        return {panelHeight:p.height,boardHeight:b.height,viewportHeight:v.bottom-v.top,clear:c.bottom<=p.top+1||c.top<p.top&&c.height>v.bottom-v.top,buttonHeight:document.getElementById('investigation-inspector-toggle').offsetHeight,labels:document.querySelectorAll('.flow-map-label').length};
      })()`);
      assert.ok(mobile.panelHeight<=320&&mobile.viewportHeight>200&&mobile.clear&&mobile.buttonHeight>=44,JSON.stringify(mobile));
      const miniClear=()=>cdp.eval("(()=>{const m=document.getElementById('flow-minimap'),r=m.getBoundingClientRect(),p=document.getElementById('investigation-inspector').getBoundingClientRect();return {clear:r.height>0&&r.bottom<=p.top,hit:m.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)),bottom:r.bottom,panelTop:p.top}})()");
      const expandedMini=await miniClear();
      assert.ok(expandedMini.clear&&expandedMini.hit,JSON.stringify(expandedMini));
      await labelShot("panel-mobile");
      await cdp.click("#investigation-inspector-toggle");
      const collapsed=await cdp.eval("({height:document.getElementById('investigation-inspector').offsetHeight,viewport:flowEffectiveViewport().bottom-flowEffectiveViewport().top,selection:state.selectedInvestigationNodeId})");
      assert.ok(collapsed.height<mobile.panelHeight&&collapsed.viewport>mobile.viewportHeight&&collapsed.selection===src.id);
      const collapsedMini=await miniClear();
      assert.ok(collapsedMini.clear&&collapsedMini.hit,JSON.stringify(collapsedMini));
      await cdp.click("#flow-minimap");
      assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),src.id);
      await labelShot("panel-mobile-collapsed");
      await cdp.click("#investigation-inspector-close");
      assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),null);
      const toolbar=await cdp.eval(`(()=>{
        const root=document.getElementById('investigation-controls'), b=el['investigation-board'].getBoundingClientRect();
        const buttons=[...root.querySelectorAll('button,summary,select')].filter(e=>e.getBoundingClientRect().width&&e.getBoundingClientRect().height);
        return {count:buttons.length,historyHidden:document.getElementById('flow-edit-history').offsetHeight===0,width:root.offsetWidth,boardWidth:b.width,allInside:buttons.every(e=>{const r=e.getBoundingClientRect();return r.left>=b.left&&r.right<=b.right&&r.height>=44&&root.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));})};
      })()`);
      assert.ok(toolbar.count===6&&toolbar.historyHidden&&toolbar.allInside,JSON.stringify(toolbar));
      await labelShot("toolbar-mobile");
      await cdp.click("#flow-display-settings summary");
      const options=await cdp.eval("(()=>{const p=document.getElementById('flow-display-options'),r=p.getBoundingClientRect(),b=el['investigation-board'].getBoundingClientRect();return {open:document.getElementById('flow-display-settings').open,inside:r.left>=b.left&&r.right<=b.right&&r.bottom<=b.bottom,hit:p.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)),controls:p.querySelectorAll('select,button').length}})()");
      assert.ok(options.open&&options.inside&&options.hit&&options.controls===4,JSON.stringify(options));
      await labelShot("toolbar-mobile-view");
      await cdp.call("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      await cdp.call("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      assert.ok(await cdp.eval("!document.getElementById('flow-display-settings').open&&document.activeElement===document.querySelector('#flow-display-settings summary')"));
      await cdp.click("#investigation-edit-mode");
      assert.ok(await cdp.eval("state.flowEditMode&&document.getElementById('flow-edit-history').offsetHeight>=44"));
      await labelShot("toolbar-mobile-edit");
      await cdp.click("#investigation-edit-mode");
      await cdp.click("#investigation-fit");
      const worldCenter=()=>cdp.eval("(()=>{const f=flowViewportCenter(),p=state.investigationPan,z=state.investigationZoom;return {x:(f.x-p.x)/z,y:(f.y-p.y)/z,z}})()");
      const beforeResize=await worldCenter();
      await cdp.call("Emulation.setDeviceMetricsOverride",{width:320,height:740,deviceScaleFactor:1,mobile:true});
      await sleep(180);
      const afterResize=await worldCenter();
      assert.ok(Math.hypot(beforeResize.x-afterResize.x,beforeResize.y-afterResize.y)<1&&beforeResize.z===afterResize.z,JSON.stringify({beforeResize,afterResize}));
      const narrow=await cdp.eval("(()=>{const r=document.getElementById('investigation-controls').getBoundingClientRect(),b=el['investigation-board'].getBoundingClientRect();return {width:r.width,height:r.height,inside:r.right<=b.right}})()");
      assert.ok(narrow.inside,JSON.stringify(narrow));
      await cdp.click("#flow-display-settings summary");
      const narrowMenu=await cdp.eval("(()=>{const r=document.getElementById('flow-display-options').getBoundingClientRect(),b=el['investigation-board'].getBoundingClientRect();return {inside:r.left>=b.left&&r.right<=b.right&&r.bottom<=b.bottom}})()");
      assert.ok(narrowMenu.inside,JSON.stringify(narrowMenu));
      await cdp.click("#flow-display-settings summary");
      await cdp.call("Emulation.setDeviceMetricsOverride",{width:820,height:1000,deviceScaleFactor:1,mobile:true});
      await sleep(180);
      await cdp.eval(`navigateToInvestigationNode(${JSON.stringify(src.id)})`);
      await cdp.click("#flow-display-settings summary");
      const tablet=await cdp.eval("(()=>{const m=document.getElementById('flow-display-options'),r=m.getBoundingClientRect(),b=el['investigation-board'].getBoundingClientRect(),p=document.getElementById('investigation-inspector').getBoundingClientRect();return {inside:r.left>=b.left&&r.right<=b.right&&r.bottom<=b.bottom,hit:[...m.querySelectorAll('button,select')].every(e=>{const a=e.getBoundingClientRect();return m.contains(document.elementFromPoint(a.left+a.width/2,a.top+a.height/2))}),separate:r.bottom<=p.top||r.right<=p.left}})()");
      assert.ok(tablet.inside&&tablet.hit&&tablet.separate,JSON.stringify(tablet));
      await labelShot("tablet-panel-view");
      await cdp.click("#flow-display-settings summary");
      await cdp.eval("clearInvestigationSelection()");
      await cdp.call("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
      await sleep(180);
      await cdp.click("#investigation-fit");
      await cdp.wait("!state.flowMapLabelFrame","desktop fit labels");
      const fitLabels=await cdp.eval("document.querySelectorAll('[data-flow-label-role=card]').length");
      assert.equal(fitLabels,2,"both fitted cards identifiable after resize");
      const fractionalLabels=[];
      for(const z of [.31,.32,.33,.34,.35,.36,.37,.38,.39]){
        await cdp.eval(`setInvestigationZoom(${z});state.investigationPan={x:100,y:90};applyInvestigationViewport()`);
        await cdp.wait("!state.flowMapLabelFrame","fractional zoom labels");
        fractionalLabels.push([z,await cdp.eval("document.querySelectorAll('[data-flow-label-role=card]').length")]);
      }
      assert.ok(fractionalLabels.every(([,n])=>n===2),JSON.stringify(fractionalLabels));
      await labelShot("toolbar-desktop");
      console.log("FLOW_REV13_FRACTIONAL_LABELS="+JSON.stringify({fitLabels,fractionalLabels,beforeResize,afterResize,narrowMenu,tablet}));
      console.log("FLOW_REV13_TOOLBAR="+JSON.stringify({toolbar,options,narrow,edit:true,undoRedo:true,keyboardEscape:true}));
      assert.deepEqual(service.getInvestigationGraph(panelProject.id),before);
      assert.deepEqual(await measureFlowView(panelProject.id,{viewportWidth:1440}),geometry);
      console.log("FLOW_REV13_PANEL="+JSON.stringify({desktop,mobile,collapsed:{height:collapsed.height,viewport:collapsed.viewport},incoming:true,canonicalUnchanged:true}));
      console.log("FLOW_REV13_MINIMAP_PANEL="+JSON.stringify({expandedMini,collapsedMini}));
    }
    // Sparse map safety regression: a visible ungrouped card occupies
    // the gap between two root groups. Preserve world anchors and the
    // same projection on a zoom round-trip below the first LOD threshold.
    {
      const sparse=service.createProject({name:"Sparse map continuity fixture"},actor);
      const a=service.createFlowWorkGroup({projectId:sparse.id,title:"West",x:40,y:160,width:600,height:400},actor);
      const b=service.createFlowWorkGroup({projectId:sparse.id,title:"East",x:10400,y:160,width:600,height:400},actor);
      const west=service.createInvestigationNode({projectId:sparse.id,title:"West member"},actor);
      const mid=service.createInvestigationNode({projectId:sparse.id,title:"Ungrouped midpoint"},actor);
      const east=service.createInvestigationNode({projectId:sparse.id,title:"East member"},actor);
      for(const [n,x,g] of [[west,90,a],[mid,5200,null],[east,10450,b]]){
        if(g) service.setFlowWorkGroupMembership({groupId:g.id,entityType:"investigation_node",entityId:n.id},actor);
        service.setBoardPosition(sparse.id,{entityType:"investigation_node",entityId:n.id,x,y:220},actor);
      }
      for(const [from,to] of [[west,mid],[mid,east],[east,west]]){
        const item=service.createInvestigationItem({nodeId:from.id,title:"Sparse link"},actor);
        service.createInvestigationItemLink({fromItemId:item.id,toNodeId:to.id,kind:"call"},actor);
      }
      const original=service.getInvestigationGraph(sparse.id);
      const measured=await measureFlowView(sparse.id,{viewportWidth:1440});
      await cdp.eval(`state.projectId=${JSON.stringify(sparse.id)};state.flowZoomPreset='map';state.flowDetailOverride=null;loadBoard()`);
      await cdp.wait("state.flowPresentation?.detail==='map'&&state.flowPresentation.representatives.size===3","sparse map ready");
      const probe=await cdp.eval(`(()=>{
        clearInvestigationSelection();setInvestigationZoom(.07);
        state.investigationPan={x:35,y:130};applyInvestigationViewport();
        const east=flowWorkGroupShell(${JSON.stringify(b.id)}), west=flowWorkGroupShell(${JSON.stringify(a.id)});
        const mid=document.querySelector('[data-entity-id="${mid.id}"]');
        const canvas=el["investigation-canvas"], projection=state.flowPresentation;
        const worldX=e=>(e.getBoundingClientRect().left-canvas.getBoundingClientRect().left)/state.investigationZoom;
        const initial=[worldX(west),worldX(mid),worldX(east)];
        const board=el["investigation-board"].getBoundingClientRect();
        const focal={x:east.getBoundingClientRect().left-board.left,y:east.getBoundingClientRect().top-board.top};
        const point=()=>({x:east.getBoundingClientRect().left-board.left,y:east.getBoundingClientRect().top-board.top});
        const error=()=>Math.hypot(point().x-focal.x,point().y-focal.y);
        setInvestigationZoom(.10,focal);const zoomError=error();
        setInvestigationZoom(.07,focal);const roundTrip=error();
        const stable=projection===state.flowPresentation;
        const originalGap=initial[2]-initial[0]-west.offsetWidth;
        // Hypothetical tile-only gap removal, leaving the other visible
        // entity fixed. Evaluate its consequences without mutating the DOM.
        const target=initial[0]+west.offsetWidth+200;
        const shift=initial[2]-target;
        const compressed=[initial[0],initial[1],target];
        return {initial,originalGap,compressed,orderReversed:compressed[2]<compressed[1],focalErrorIfUnmapped:shift*.07,
          gapMidOccupied:initial[1]>initial[0]+west.offsetWidth&&initial[1]<initial[2],
          zoomError,roundTrip,stable,edgeCount:projection.edges.length,
          restored:[worldX(west),worldX(mid),worldX(east)]};
      })()`);
      assert.ok(probe.originalGap>9000&&probe.gapMidOccupied);
      assert.equal(probe.edgeCount,3);
      assert.ok(probe.orderReversed&&probe.focalErrorIfUnmapped>600);
      assert.ok(probe.zoomError<1.5&&probe.roundTrip<1.5&&probe.stable);
      assert.ok(probe.initial.every((value,i)=>Math.abs(value-probe.restored[i])<.1));
      await cdp.wait("!state.flowMapLabelFrame","tiny map labels ready");
      const marker=await cdp.eval(`(()=>{const m=document.querySelector('[data-flow-label-key="investigation_node:${mid.id}"].flow-map-marker');return m?{width:m.offsetWidth,height:m.offsetHeight,title:m.title}:null})()`);
      assert.ok(marker&&marker.width===18&&marker.height===18&&marker.title==="Ungrouped midpoint",JSON.stringify(marker));
      const tinyGroups=await cdp.eval(`[...document.querySelectorAll('[data-flow-label-role="group"]')].filter(e=>e.title.startsWith("West")||e.title.startsWith("East")).length`);
      assert.equal(tinyGroups,2,"tiny overview retains both group identities");
      await labelShot("navigation-overview");
      await cdp.click(`[data-flow-label-key="investigation_node:${mid.id}"].flow-map-marker`);
      assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),mid.id);
      await cdp.eval("clearInvestigationSelection();setInvestigationZoom(.18);state.investigationPan={x:60,y:130};applyInvestigationViewport()");
      await cdp.wait("!state.flowMapLabelFrame","group entry control ready");
      const beforeEntry=await cdp.eval("({zoom:state.investigationZoom,pan:{...state.investigationPan}})");
      await labelShot("navigation-entry-control");
      await cdp.click(`[data-flow-label-key="flow_work_group:${a.id}"] .flow-map-enter`);
      assert.equal(await cdp.eval("state.flowDrillStack.at(-1)?.groupId"),a.id);
      await labelShot("navigation-entered");
      await cdp.click('[data-flow-drill-depth="0"]');
      assert.deepEqual(await cdp.eval("({zoom:state.investigationZoom,pan:{...state.investigationPan}})"),beforeEntry);
      const miniNames=await cdp.eval("[...document.querySelectorAll('#flow-minimap rect>title')].map(e=>e.textContent)");
      assert.ok(miniNames.includes("West")&&miniNames.includes("East")&&miniNames.includes("Ungrouped midpoint"));
      console.log("FLOW_REV13_NAVIGATION="+JSON.stringify({marker,miniNames,entered:true,returned:true,canonicalUnchanged:true}));
      assert.deepEqual(service.getInvestigationGraph(sparse.id),original);
      assert.deepEqual(await measureFlowView(sparse.id,{viewportWidth:1440}),measured);
      console.log("FLOW_MAP_COMPRESSION_SAFETY="+JSON.stringify({...probe,canonicalUnchanged:true}));
    }
    {
      const results=[];
      await cdp.eval(`state.flowDetailOverride=null;state.flowZoomPreset='map';state.projectId=${JSON.stringify(mapProject.id)};loadBoard()`);
      await cdp.wait("state.flowPresentation?.detail==='map' && state.flowPresentation.representatives.size===4","map capture comparison ready");
      for(const zoom of [.10,.23,.40,.80,1.05]){
        await cdp.eval(`setInvestigationZoom(${zoom});state.flowMapLod=null;redrawFlowDrill()`);
        await cdp.wait("!state.flowMapLabelFrame && state.flowMapLabelCandidates!==null","map capture comparison labels ready");
        const expected=await cdp.eval(`({
          cards:[...document.querySelectorAll('#investigation-nodes > .investigation-node')].filter(e=>!e.inert).map(e=>({entityId:e.dataset.entityId})),
          groups:[...document.querySelectorAll('#investigation-groups > .flow-work-group')].filter(e=>!e.inert).map(e=>({entityId:e.dataset.flowWorkGroupId})),
          connections:state.flowPresentation.edges.map(e=>{const kinds=Object.create(null);for(const l of e.links){const k=l.kind||'link';kinds[k]=(kinds[k]||0)+1;}return {from:e.from,to:e.to,count:e.links.length,kinds,aggregate:e.aggregate}}),
          displayBounds:[...state.flowPresentation.mapBounds].map(([entityId,r])=>({entityId,x:r.left,y:r.top,width:r.right-r.left,height:r.bottom-r.top}))
        })`);
        const actual=await call("questboard_capture_flow_view",{projectId:mapProject.id,viewportWidth:1440,viewportHeight:900,zoom});
        assert.equal(actual.detail,"map");
        assert.equal(actual.zoom,zoom);
        assert.ok(Number.isFinite(actual.pan.x)&&Number.isFinite(actual.pan.y));
        assert.deepEqual(ids(actual.cards),ids(expected.cards));
        assert.deepEqual(ids(actual.groups),ids(expected.groups));
        assert.deepEqual(edgeSignature(actual.connections),edgeSignature(expected.connections));
        const byId=values=>values.slice().sort((a,b)=>a.entityId.localeCompare(b.entityId));
        assert.deepEqual(byId(actual.displayBounds),byId(expected.displayBounds));
        results.push({zoom,cards:actual.cards.length,groups:actual.groups.length,edges:actual.connections.length});
      }
      assert.deepEqual(await measureFlowView(mapProject.id,{viewportWidth:1440}),mapGeometry);
      assert.deepEqual(service.getInvestigationGraph(mapProject.id),mapBefore);
      console.log("FLOW_MAP_CAPTURE_PARITY="+JSON.stringify({results,canonicalUnchanged:true}));
    }
    {
      const project=service.createProject({name:"Map equal-width nested review"},actor);
      const root=service.createFlowWorkGroup({projectId:project.id,title:"Root",x:40,y:90,width:1200,height:900},actor);
      const nested=service.createFlowWorkGroup({projectId:project.id,title:"Nested",parentGroupId:root.id,x:50,y:160,width:1200,height:700},actor);
      const leaf=service.createFlowWorkGroup({projectId:project.id,title:"Leaf",parentGroupId:nested.id,x:60,y:230,width:1200,height:500},actor);
      const target=service.createInvestigationNode({projectId:project.id,title:"Hidden destination"},actor);
      const source=service.createInvestigationNode({projectId:project.id,title:"Visible source"},actor);
      service.setFlowWorkGroupMembership({groupId:leaf.id,entityType:"investigation_node",entityId:target.id},actor);
      service.setBoardPosition(project.id,{entityType:"investigation_node",entityId:target.id,x:90,y:330},actor);
      service.setBoardPosition(project.id,{entityType:"investigation_node",entityId:source.id,x:1400,y:330},actor);
      const item=service.createInvestigationItem({nodeId:source.id,title:"Source item"},actor);
      service.createInvestigationItemLink({fromItemId:item.id,toNodeId:target.id,kind:"call"},actor);
      service.createInvestigationItemLink({fromItemId:item.id,toNodeId:target.id,kind:"write"},actor);
      const graph=service.getInvestigationGraph(project.id);
      const geometry=await measureFlowView(project.id,{viewportWidth:1440});
      await cdp.eval(`state.projectId=${JSON.stringify(project.id)};state.flowZoomPreset='map';state.flowDetailOverride=null;loadBoard()`);
      await cdp.wait("state.flowPresentation?.detail==='map'&&state.flowPresentation.representatives.size===2","review fixture");
      const summaries=()=>cdp.eval("[...state.flowPresentation.summarized].filter(id=>!state.flowPresentation.hiddenGroups.has(id)).map(id=>flowWorkGroupById(id).title)");
      await cdp.eval("setInvestigationZoom(.10);setInvestigationZoom(.21)");
      assert.deepEqual(await summaries(),["Root"]);
      const before=await view();
      await cdp.eval(`enterFlowGroup(${JSON.stringify(root.id)});setInvestigationZoom(.8);leaveFlowGroup(0)`);
      assert.deepEqual(await view(),before);
      assert.deepEqual(await summaries(),["Root"]);
      await cdp.eval("setInvestigationZoom(.23)");
      assert.deepEqual(await summaries(),["Nested"]);
      await cdp.eval("setInvestigationZoom(.29)");
      assert.deepEqual(await summaries(),["Leaf"]);
      await cdp.eval("setInvestigationZoom(.35)");
      assert.deepEqual(await summaries(),[]);
      await cdp.eval("setInvestigationZoom(.10);state.investigationPan={x:80,y:90};applyInvestigationViewport()");
      await cdp.wait("!state.flowMapLabelFrame","edge labels ready");
      const edgeLabel=await cdp.eval("(()=>{const e=document.querySelector('.flow-map-label[data-flow-label-role=edge]');const path=document.querySelector('path.flow-aggregate-edge');return {font:e?parseFloat(getComputedStyle(e).fontSize):0,tooltip:!!path?.querySelector('title'),text:e?.textContent}})()");
      assert.ok(edgeLabel.tooltip);
      assert.ok(edgeLabel.font>=11&&edgeLabel.text.includes('2'),"aggregate count readable at 10%");
      await cdp.eval("state.flowFoldDepth='1';redrawFlowDrill()");
      await cdp.eval(`selectInvestigationNode(${JSON.stringify(source.id)});document.querySelector('.investigation-inspector-item-targets button.investigation-target-jump').click()`);
      assert.equal(await cdp.eval("state.selectedInvestigationNodeId"),target.id);
      assert.equal(await cdp.eval(`document.querySelector('[data-entity-id="${target.id}"]').inert`),false);
      assert.equal(await cdp.eval("state.flowDrillStack.length"),3);
      const mini=await cdp.eval(`(()=>{updateFlowMiniMapViewport();const m=state.flowMiniMap,r=flowEffectiveViewport(),z=state.investigationZoom,p=state.investigationPan;return {top:r.top,right:r.right,boardWidth:el['investigation-board'].clientWidth,dy:Math.abs(Number(m.viewport.getAttribute('y'))-(m.y+(r.top-p.y)/z*m.scale)),dw:Math.abs(Number(m.viewport.getAttribute('width'))-(r.right-r.left)/z*m.scale)}})()`);
      assert.ok(mini.top>=96&&mini.right<mini.boardWidth&&mini.dy<.001&&mini.dw<.001);
      await cdp.eval("leaveFlowGroup(0);state.flowFoldDepth='saved';redrawFlowDrill()");
      assert.deepEqual(service.getInvestigationGraph(project.id),graph);
      assert.deepEqual(await measureFlowView(project.id,{viewportWidth:1440}),geometry);
      console.log("FLOW_MAP_REVIEW_FIXES="+JSON.stringify({equalWidthLayers:true,restoredLod:true,directJump:true,mini,edgeLabel,canonicalUnchanged:true}));
    }
    {
      // A broad ungrouped grid deliberately keeps all nodes visible to
      // the projection, while the camera sees only a small portion.
      const large=service.createProject({name:"Map performance 360 nodes"},actor);
      const nodes=[];
      for(let i=0;i<360;i++){
        const n=service.createInvestigationNode({projectId:large.id,title:"Performance node "+i},actor);
        nodes.push(n);
        service.setBoardPosition(large.id,{entityType:"investigation_node",entityId:n.id,x:40+(i%20)*480,y:90+Math.floor(i/20)*240},actor);
      }
      for(let i=0;i<nodes.length;i++){
        const item=service.createInvestigationItem({nodeId:nodes[i].id,title:"Outgoing link "+i},actor);
        for(const offset of [1,20]) service.createInvestigationItemLink({fromItemId:item.id,toNodeId:nodes[(i+offset)%nodes.length].id,kind:"call"},actor);
      }
      await cdp.eval(`state.projectId=${JSON.stringify(large.id)};state.flowZoomPreset='map';state.flowDetailOverride=null;loadBoard()`);
      await cdp.wait("state.flowPresentation?.detail==='map'&&state.flowPresentation.representatives.size===360","large map fixture ready");
      const performanceResult=await cdp.eval(`(async()=>{
        const raf=()=>new Promise(resolve=>requestAnimationFrame(resolve));
        clearInvestigationSelection();setInvestigationZoom(.8);
        state.investigationPan={x:40,y:70};applyInvestigationViewport();await raf();await raf();
        const stats=values=>{const a=values.slice().sort((a,b)=>a-b);return {median:a[Math.floor(a.length/2)],p95:a[Math.ceil(a.length*.95)-1],max:a.at(-1)}};
        const pan=[],zoom=[],frames=[],routes=[],draw=[],route=[];
        const originalDraw=drawInvestigationEdges,originalRoute=routeFlowMapEdge;
        let routeElapsed=0;
        drawInvestigationEdges=(...args)=>{const t=performance.now();routeElapsed=0;try{return originalDraw(...args)}finally{draw.push(performance.now()-t);route.push(routeElapsed)}};
        routeFlowMapEdge=(...args)=>{const t=performance.now();try{return originalRoute(...args)}finally{routeElapsed+=performance.now()-t}};
        for(let i=0;i<30;i++){
          state.investigationPan.x-=5;
          const t=performance.now();applyInvestigationViewport();renderFlowMapLabels();pan.push(performance.now()-t);
          const a=await raf(),b=await raf();frames.push(b-a);
        }
        for(let i=0;i<20;i++){
          const t=performance.now();setInvestigationZoom(i%2?.79:.81);renderFlowMapLabels();zoom.push(performance.now()-t);await raf();
        }
        for(let i=0;i<4;i++){
          const t=performance.now();setInvestigationZoom(i%2?.8:1.05);renderFlowMapLabels();routes.push(performance.now()-t);await raf();
        }
        drawInvestigationEdges=originalDraw;routeFlowMapEdge=originalRoute;
        return {nodes:state.flowPresentation.representatives.size,edges:state.flowPresentation.edges.length,labels:state.flowMapLabelCandidates.length,pan:stats(pan),withinTierZoom:stats(zoom),frameInterval:stats(frames),tierCrossing:stats(routes),draw:stats(draw),route:stats(route)};
      })()`);
      console.log("FLOW_MAP_PERFORMANCE="+JSON.stringify(performanceResult));
      // Check exact route coordinates across all 720 edges against the
      // previous per-edge obstacle filtering, including reciprocal routes.
      const routeParity=await cdp.eval(`(()=>{
        const original=routeFlowMapEdge;let compared=0;
        routeFlowMapEdge=(start,end,obstacles,reverse,from,to)=>{
          const legacy=obstacles.filter(r=>r.owner!==from&&r.owner!==to)
            .map(r=>({left:r.left,right:r.right,top:r.top,bottom:r.bottom}));
          const expected=original(start,end,legacy,reverse);
          const actual=original(start,end,obstacles,reverse,from,to);
          if(JSON.stringify(expected)!==JSON.stringify(actual))
            throw Error('map route changed at edge '+compared);
          compared++;return actual;
        };
        try { drawInvestigationEdges();return compared; }
        finally { routeFlowMapEdge=original; }
      })()`);
      assert.equal(routeParity,720,"all routes must match before/after obstacle reuse");
      console.log("FLOW_MAP_ROUTE_PARITY="+JSON.stringify({edges:routeParity,identical:true}));
    }
  } finally {
    if(measuredPort===undefined)delete process.env.QUESTBOARD_PORT;
    else process.env.QUESTBOARD_PORT=measuredPort;
  }
  await verifyFlowWireContinuity(cdp);
  await verifyFlowNavigation(cdp);
  console.log(JSON.stringify({status:"FLOW_UI_CHROME_PASS",initialFlowVisibleMs,firstVisibleWhileCodeMapLoading,refreshVisible,spinnerModes,result,locked,moved,
    resized:{width:resized.width,height:resized.height},groupHeader,goalView,groupCollision,
    capture:{source:capture.geometry.source,cards:capture.cards.length,groups:capture.groups.length},
    afterWheel,readability,scrolled,touch,disposableFixture:true},null,2));
}

// Inspect both the inert preview and the live folded surface across the
// parent's reveal boundary. The label may be outside; its frame must not be.
async function verifyFoldAppearance(cdp,child) {
  for(const [z,preview] of [[.33,true],[.38,false],[.4999,false],[.5001,false],[.53,false],[.33,true]]) {
    await cdp.eval(`state.investigationZoom=${z};state.investigationPan={x:45,y:110};applyInvestigationViewport()`);
    await cdp.wait("!state.flowMapLabelFrame&&!state.flowMapScale?.frame","settled folded map");
    const frame=await cdp.eval(`(()=>{
      const preview=${preview};
      const e=preview?document.querySelector('.flow-map-footprints > i[data-surface="folded"]'):flowWorkGroupShell("${child.id}");
      if(!e || !e.getClientRects().length || (!preview && e.inert))return null;
      const s=getComputedStyle(e,preview?null:"::before");
      const spread=s.boxShadow.match(/([.0-9]+)px inset$/);
      return {width:e.getBoundingClientRect().width, radius:parseFloat(s.borderTopLeftRadius)*state.investigationZoom,
        stroke:spread && Number(spread[1])*state.investigationZoom};
    })()`);
    assert.ok(frame && Math.abs(frame.width-child.width*z)<.1,"preserve authored fold width at "+z);
    assert.ok(Math.abs(frame.stroke-1)<.01,"both ends must close with a constant 1px inset stroke at "+z);
    assert.ok(Math.abs(frame.radius-6)<.1,"consistent rounded fold at "+z);
  }
  console.log("FLOW_FOLD_APPEARANCE_PASS");
}

// The same raw links must retain their approach and physical endpoint when
// automatic ownership changes. Manual folds remain real terminals.
async function verifyFlowWireContinuity(cdp) {
  const {id:projectId}=service.createProject({name:"Zoom wire handoff"},actor);
  const area=(title,x,width,extra={})=>service.createFlowWorkGroup({projectId,title,x,y:64,width,height:846,...extra},actor);
  const left=area("Booking",72,870),right=area("Boarding",1030,436);
  const folded=area("Payment",107,800,{parentGroupId:left.id,collapsed:true,y:484,height:386});
  const add=(title,x,y,group)=>{
    const node=service.createInvestigationNode({projectId,title},actor);
    const ref={entityType:"investigation_node",entityId:node.id};
    service.setBoardPosition(projectId,{...ref,x,y},actor);
    if(group)service.setFlowWorkGroupMembership({...ref,groupId:group.id},actor);
    return node.id;
  };
  const book=add("Reservation",560,174,left),ticket=add("Ticket",1083,174,right);
  const gate=add("Gate",1083,562,right),pay=add("Pay",539,584,folded);
  const cancel=add("Refund",530,1020),report=add("Report",1712,562);
  const link=(nodeId,toNodeId)=>{
    const item=service.createInvestigationItem({nodeId,title:"Connection"},actor);
    return service.createInvestigationItemLink({fromItemId:item.id,toNodeId,kind:"call"},actor).id;
  };
  const main=link(book,ticket),parallel=link(book,ticket),refund=link(cancel,ticket);
  const inside=link(ticket,gate),out=link(gate,report),manual=link(cancel,pay);
  const before=service.getInvestigationGraph(projectId);
  await cdp.call("Page.navigate",{url:"http://127.0.0.1:"+server.address().port+"/?view=investigation"});
  await cdp.wait(`state.projects.some(p=>p.id==="${projectId}")&&!state.busy`,"wire fixture ready");
  await cdp.eval(`state.projectId="${projectId}";state.flowZoomPreset="map";state.flowDetailOverride=null;loadBoard()`);
  await cdp.wait(`state.boardLoadedProjectId==="${projectId}"&&state.flowPresentation?.detail==="map"&&!state.codeMapLoading&&!state.flowMapLabelFrame`,"wire map loaded");
  const shot=async z=>{
    await cdp.eval(`state.investigationZoom=${z};state.investigationPan={x:40,y:100};applyInvestigationViewport(true);true`);
    await cdp.wait("!state.flowMapLabelFrame&&!state.flowMapScale?.frame","settled ownership "+z);
    return cdp.eval(`Object.fromEntries(state.flowPresentation.edges.flatMap(e=>{
      const path=e.readerPath,css=getComputedStyle(path);
      return e.links.map(l=>[l.id,{d:path.getAttribute("d"),marker:path.getAttribute("marker-end"),to:e.to,
        count:e.links.length,ink:parseFloat(css.stroke.split("/")[1] ?? css.opacity),visible:css.visibility,pointer:css.pointerEvents}]);
    }))`);
  };
  for (const [a,b] of [[.2665,.2669],[.5319,.5323],[.5323,.5319],[.2669,.2665]]) {
    const old=await shot(a),next=await shot(b);
    for (const id of [main,parallel,refund,out,manual]) {
      assert.equal(next[id].d,old[id].d,"route jumped "+a+" → "+b+" "+old[id].d);
      assert.equal(next[id].marker,old[id].marker,"marker changed "+a+" → "+b);
    }
    assert.equal(next[main].count,2);
    assert.deepEqual(next[main],next[parallel]);
    if(b>.2667)assert.equal(next[manual].to,"flow_work_group:"+folded.id);
    if(b<.5321)assert.equal(next[inside],undefined);
    else {
      assert.equal(next[inside].visible,"hidden");
      assert.equal(next[inside].pointer,"none");
    }
  }
  const far=await shot(.16),middle=await shot(.59),close=await shot(.7);
  assert.match(far[main].d,/L 1030 /,"far zoom stops at the summarized boundary");
  const arrival=id=>Number(far[id].d.split(" ").at(-1));
  assert.ok((arrival(refund)-arrival(main))*.16>=11,"far summary must separate inbound arrowheads: "+far[refund].d);
  assert.match(close[main].d,/L 1083 /,"full zoom enters the actual card");
  assert.ok(middle[inside].ink>0 && middle[inside].ink<1);
  assert.equal(close[inside].ink,1);
  assert.deepEqual(service.getInvestigationGraph(projectId),before);
  console.log("FLOW_WIRE_CONTINUITY_PASS");
}

// Isolated navigation contract. "node scripts/flow-ui-chrome-e2e.mjs --navigation-only"
// exercises this fixture without capture, arrangement or the large route benchmark.
async function verifyFlowNavigation(cdp) {
  const {id:projectId}=service.createProject({name:"Read without zoom"},actor);
  const root=service.createFlowWorkGroup({projectId,title:"Region",x:50,y:90,width:620,height:1150},actor);
  const child=service.createFlowWorkGroup({projectId,parentGroupId:root.id,title:"Saved fold",collapsed:true,x:90,y:460,width:500,height:690},actor);
  const add=(title,description,x,y,group)=>{
    const card=service.createInvestigationNode({projectId,title,description},actor);
    service.setBoardPosition(projectId,{entityType:"investigation_node",entityId:card.id,x,y},actor);
    if(group)service.setFlowWorkGroupMembership({groupId:group.id,entityType:"investigation_node",entityId:card.id},actor);
    return card;
  };
  const source=add("Trace a request across service boundaries without changing the map scale","Follow the selected packet.",820,330);
  const target=add("Inspect a hidden request from a summarized group","Verify delivery and retries.",120,200,root);
  const nested=add("Inspect a previously collapsed descendant","Keep its parent folded.",140,560,child);
  for(let i=0;i<23;i++)add("Checkpoint "+(i+1),"Checkpoint details.",140,800+190*i,child);
  for(const [from,to,kind] of [[source,target,"call"],[source,target,"write"],[target,source,"call"]]){
    const item=service.createInvestigationItem({nodeId:from.id,title:"Connection"},actor);
    service.createInvestigationItemLink({fromItemId:item.id,toNodeId:to.id,kind},actor);
  }
  const before=service.getInvestigationGraph(projectId);
  const camera=()=>cdp.eval("({zoom:state.investigationZoom,pan:{...state.investigationPan},path:state.flowDrillStack.map(e=>e.groupId),isolated:state.flowIsolated,folded:[...state.flowPresentation.folded]})");
  const selection=()=>cdp.eval(`({
    node:state.selectedInvestigationNodeId,group:state.selectedFlowGroupId,trace:state.flowTraceCardKey,
    hidden:el["investigation-inspector"].classList.contains("hidden"),
    collapsed:el["investigation-inspector"].classList.contains("inspector-collapsed"),
    selected:[...document.querySelectorAll(".investigation-node.selected,.flow-work-group.selected")].map(e=>e.dataset.entityId||e.dataset.flowWorkGroupId)
  })`);
  const empty={node:null,group:null,trace:null,hidden:true,collapsed:false,selected:[]};
  const read=async(card,incoming,outgoing)=>{
    const r=await cdp.eval(`(()=>{
      const summary=document.querySelector('[data-flow-inspector-summary="${card.id}"]');
      const body=el["investigation-inspector-body"];
      return {title:el["investigation-inspector-title"].textContent,text:summary?.innerText,
        top:body.scrollTop,overflow:body.scrollWidth-body.clientWidth,
        visible:!!summary&&summary.getBoundingClientRect().top<body.getBoundingClientRect().bottom};
    })()`);
    assert.equal(r.title,card.title);
    assert.ok(r.visible&&r.top===0&&r.overflow<=1,"readable from top: "+JSON.stringify(r));
    assert.ok(r.text.includes(card.description)&&r.text.includes("Incoming "+incoming)&&r.text.includes("Outgoing "+outgoing),r.text);
  };
  const load=async id=>{
    await cdp.eval(`state.projectId=${JSON.stringify(id)};state.flowZoomPreset="map";state.flowDetailOverride=null;loadBoard()`);
    await cdp.wait(`state.boardLoadedProjectId==="${id}"&&state.flowPresentation?.detail==="map"&&!state.codeMapLoading&&!state.flowMapLabelFrame`,"navigation fixture");
  };
  const writes=[];
  const onRequest=req=>{if(!["GET","HEAD"].includes(req.method))writes.push([req.method,req.url]);};
  await cdp.call("Page.navigate",{url:"http://127.0.0.1:"+server.address().port+"/?view=investigation"});
  await cdp.wait(`state.projects.some(p=>p.id==="${projectId}")&&!state.busy`,"navigation project ready");
  await load(projectId);
  if(process.argv.includes("--fold-appearance-only"))return verifyFoldAppearance(cdp,child);
  server.on("request",onRequest);
  await cdp.eval("clearInvestigationSelection();state.flowTraceDepth=1;setInvestigationZoom(.33);state.investigationPan={x:45,y:110};applyInvestigationViewport()");
  await cdp.wait("!state.flowMapLabelFrame","initial map labels");
  const base=await camera();
  const groupLabel=`[data-flow-label-role="group"][data-flow-label-key="flow_work_group:${root.id}"]`;
  const cardLabel=`[data-flow-label-role="card"][data-flow-label-key="investigation_node:${source.id}"]`;
  assert.equal(await cdp.eval(`state.flowPresentation.summarized.has("${root.id}")&&state.flowPresentation.folded.has("${child.id}")`),true);
  await cdp.click(cardLabel);
  await read(source,1,2);
  assert.deepEqual(await camera(),base,"visible card must stay put");
  const cardSelection={...empty,node:source.id,trace:"investigation_node:"+source.id,hidden:false,selected:[source.id]};
  assert.deepEqual(await selection(),cardSelection);
  await cdp.click(groupLabel);
  const groupSelection={...empty,group:root.id,hidden:false,selected:[root.id]};
  assert.deepEqual(await selection(),groupSelection);
  assert.deepEqual(await cdp.eval(`[Number(document.querySelector('[data-flow-member-list="${root.id}"]').dataset.flowMemberCount),state.flowPresentation.summaries.get("${root.id}").cards,document.querySelectorAll('[data-flow-member-preview]').length]`),[25,25,24]);
  await cdp.click(`[data-flow-member-preview="${target.id}"]`);
  await read(target,2,1);
  assert.deepEqual(await selection(),groupSelection);
  assert.deepEqual(await camera(),base,"reading a hidden card must not zoom, pan, unfold or drill");
  assert.equal(await cdp.eval(`[...el["investigation-inspector-body"].querySelectorAll("button")].some(b=>b.textContent==="Edit node")`),false);
  await cdp.click("[data-flow-member-back]");
  const last=await cdp.eval(`(()=>{
    const row=[...document.querySelectorAll('[data-flow-member-preview]')].at(-1);
    row.scrollIntoView({block:"center"});return {id:row.dataset.flowMemberPreview,top:el["investigation-inspector-body"].scrollTop};
  })()`);
  assert.ok(last.top>0);
  await cdp.click(`[data-flow-member-preview="${last.id}"]`);
  assert.equal(await cdp.eval('el["investigation-inspector-body"].scrollTop'),0);
  await cdp.click("[data-flow-member-back]");
  assert.deepEqual(await cdp.eval(`[el["investigation-inspector-body"].scrollTop,document.activeElement.dataset.flowMemberPreview]`),[last.top,last.id]);
  await cdp.click(".flow-member-pager button:last-child");
  assert.equal(await cdp.eval("document.querySelectorAll('[data-flow-member-preview]').length"),1);
  await cdp.click("#investigation-inspector-close");
  // Real overlay double-click: the intermediate click must not replace A's snapshot.
  await cdp.click(cardLabel);
  const point=await cdp.eval(`(()=>{const r=document.querySelector('${groupLabel}').getBoundingClientRect();return {x:r.left+8,y:r.top+r.height/2}})()`);
  for(const clickCount of [1,2])for(const type of ["mousePressed","mouseReleased"])
    await cdp.call("Input.dispatchMouseEvent",{type,...point,button:"left",clickCount});
  assert.deepEqual((await camera()).path,[root.id]);
  await cdp.click(".flow-drill-isolate");
  await cdp.eval(`selectFlowWorkGroup("${child.id}")`);
  await cdp.click("#investigation-inspector-toggle");
  const parentCamera=await camera(), parentSelection=await selection();
  assert.deepEqual(parentSelection,{...groupSelection,group:child.id,selected:[child.id],collapsed:true});
  await cdp.eval(`enterFlowGroup("${child.id}");state.flowTraceDepth=2;selectInvestigationNode("${nested.id}")`);
  assert.deepEqual((await camera()).path,[root.id,child.id]);
  assert.equal((await selection()).node,nested.id);
  for(const type of ["keyDown","keyUp"])await cdp.call("Input.dispatchKeyEvent",{type,key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
  assert.deepEqual(await camera(),parentCamera);
  assert.deepEqual(await selection(),parentSelection);
  await cdp.click('[data-flow-drill-depth="0"]');
  assert.deepEqual(await camera(),base);
  assert.deepEqual(await selection(),cardSelection);
  assert.equal(await cdp.eval("state.flowTraceDepth"),1);
  await cdp.click("#investigation-inspector-close");
  await cdp.click(groupLabel+" .flow-map-enter");
  await cdp.eval(`selectInvestigationNode("${target.id}")`);
  await cdp.click('[data-flow-drill-depth="0"]');
  assert.deepEqual(await camera(),base);
  assert.deepEqual(await selection(),empty);
  assert.deepEqual(service.getInvestigationGraph(projectId),before);
  assert.deepEqual(writes,[],"preview and drill should make no mutation requests");

  // Reject stale snapshots after an external membership change, deletion or project switch.
  const enterWithSelection=async()=>cdp.eval(`selectInvestigationNode("${source.id}");enterFlowGroup("${root.id}")`);
  await enterWithSelection();
  service.setFlowWorkGroupMembership({groupId:child.id,entityType:"investigation_node",entityId:source.id},actor);
  await load(projectId);
  await cdp.click('[data-flow-drill-depth="0"]');
  assert.deepEqual(await selection(),empty);
  await enterWithSelection();
  service.deleteInvestigationNode(source.id,actor);
  await load(projectId);
  await cdp.click('[data-flow-drill-depth="0"]');
  assert.deepEqual(await selection(),empty);
  await cdp.eval(`selectFlowWorkGroup("${root.id}");enterFlowGroup("${root.id}")`);
  console.log("FLOW_READ_DRILL="+JSON.stringify({zoom:base.zoom,cards:25,restoreScroll:last.top,overlayDoubleClick:true,nestedEscape:true,staleCleared:true}));

  // The empty space in a tall saved group must not force a microscope zoom.
  // A second group crosses LOD, revealing a card beyond its saved border.
  const fitProject=service.createProject({name:"Painted map Fit"},actor);
  const tall=service.createFlowWorkGroup({projectId:fitProject.id,title:"Tall sparse region",x:60,y:90,width:1200,height:4500},actor);
  const small=service.createFlowWorkGroup({projectId:fitProject.id,title:"Small region",x:540,y:310,width:600,height:320},actor);
  const folded=service.createFlowWorkGroup({projectId:fitProject.id,title:"Folded endpoint",x:1320,y:130,width:390,height:350,collapsed:true},actor);
  const addFit=(title,x,y,group)=>{
    const n=service.createInvestigationNode({projectId:fitProject.id,title},actor);
    service.setBoardPosition(fitProject.id,{entityType:"investigation_node",entityId:n.id,x,y},actor);
    if(group)service.setFlowWorkGroupMembership({groupId:group.id,entityType:"investigation_node",entityId:n.id},actor);
    return n.id;
  };
  addFit("Visible member",120,230,tall);
  const revealed=addFit("Revealed member",630,430,small);
  const single=addFit("Standalone",1840,250);
  const sink=addFit("Hidden endpoint",1330,210,folded);
  const link=service.createInvestigationItem({nodeId:single,title:"Call the folded endpoint"},actor);
  service.createInvestigationItemLink({fromItemId:link.id,toNodeId:sink,kind:"call"},actor);
  const original=service.getInvestigationGraph(fitProject.id);
  await load(fitProject.id);
  assert.deepEqual(await selection(),empty);
  assert.deepEqual((await camera()).path,[]);
  const fit=async()=>{
    await cdp.click("#investigation-fit");
    await cdp.wait("!state.flowMapLabelFrame","fit settled");
    const result=await cdp.eval(`(()=>{
      const board=el["investigation-board"].getBoundingClientRect(), v=flowEffectiveViewport();
      const canvas=el["investigation-canvas"].getBoundingClientRect(),z=state.investigationZoom;
      const cards=[...el["investigation-nodes"].children].filter(card=>!card.inert);
      const rectangles=cards.map(card=>card.getBoundingClientRect());
      for(const r of state.flowPresentation.mapBounds.values())rectangles.push({
        left:canvas.left+r.left*z,right:canvas.left+r.right*z,top:canvas.top+r.top*z,bottom:canvas.top+r.bottom*z});
      return {zoom:z,pan:{...state.investigationPan},inside:rectangles.every(r=>r.left>=board.left+v.left-2&&r.right<=board.left+v.right+2&&r.top>=board.top+v.top-2&&r.bottom<=board.top+v.bottom+2),
        cards:cards.map(c=>c.dataset.entityId).sort(),groups:state.flowPresentation.mapBounds.size,persisted:loadInvestigationZoom()};
    })()`);
    assert.ok(result.inside&&result.groups===3&&result.cards.includes(single),"all painted bounds fit: "+JSON.stringify(result));
    assert.equal(result.zoom,result.persisted);
    const distance=await cdp.eval(`(()=>{
      const edge=document.querySelector('#investigation-edges > path[data-flow-to="flow_work_group:${folded.id}"]');
      const p=edge.getPointAtLength(edge.getTotalLength()).matrixTransform(edge.getScreenCTM());
      const h=flowWorkGroupShell("${folded.id}").querySelector(".investigation-group-head").getBoundingClientRect();
      return Math.hypot(Math.max(0,h.left-p.x,p.x-h.right),Math.max(0,h.top-p.y,p.y-h.bottom));
    })()`);
    assert.ok(distance<=3,"folded endpoint must use the post-Fit transform: "+distance);
    return result;
  };
  await cdp.eval("setInvestigationZoom(.33)");
  assert.equal(await cdp.eval(`state.flowPresentation.summarized.has("${small.id}")`),true);
  const first=await fit();
  assert.ok(first.zoom>.4&&first.cards.includes(revealed),"use painted extent and cross group threshold");
  assert.deepEqual(await fit(),first,"Fit must be stable after LOD changes");
  await cdp.call("Emulation.setDeviceMetricsOverride",{width:430,height:820,deviceScaleFactor:1,mobile:true});
  await cdp.wait("innerWidth===430&&!state.flowMapLabelFrame","phone viewport");
  await cdp.eval(`selectInvestigationNode("${single}")`);
  const mobile=await fit();
  assert.deepEqual(await fit(),mobile,"Fit must be stable above the bottom panel");
  await cdp.call("Emulation.clearDeviceMetricsOverride");
  await cdp.wait("innerWidth>1024","desktop viewport");
  // Task-only Flow has a different renderer. Its preview must re-open after drill.
  const legacy=service.createProject({name:"Task-only preview"},actor);
  const legacyGroup=service.createFlowWorkGroup({projectId:legacy.id,title:"Task region",x:50,y:90,width:620,height:640},actor);
  const task=service.createTask({projectId:legacy.id,title:"Inspect a legacy Task",description:"Retain the selected task."},actor);
  service.setFlowWorkGroupMembership({groupId:legacyGroup.id,entityType:"task",entityId:task.id},actor);
  await load(legacy.id);
  await cdp.eval("setInvestigationZoom(.33);state.investigationPan={x:45,y:110};applyInvestigationViewport()");
  await cdp.wait("!state.flowMapLabelFrame","task labels");
  const legacyLabel=`[data-flow-label-role="group"][data-flow-label-key="flow_work_group:${legacyGroup.id}"]`;
  await cdp.click(legacyLabel);
  await cdp.click(`[data-flow-member-preview="${task.id}"]`);
  await read(task,0,0);
  const legacyCamera=await camera();
  await cdp.click(legacyLabel+" .flow-map-enter");
  await cdp.click('[data-flow-drill-depth="0"]');
  await read(task,0,0);
  assert.deepEqual(await camera(),legacyCamera);
  server.off("request",onRequest);
  assert.deepEqual(writes,[],"Fit should make no mutation requests");
  assert.deepEqual(service.getInvestigationGraph(fitProject.id),original);
  console.log("FLOW_PAINTED_FIT="+JSON.stringify({desktop:first.zoom,phone:mobile.zoom,standalone:true,inside:true,edgeEndpoint:true,taskReturn:true,canonicalUnchanged:true}));
}
