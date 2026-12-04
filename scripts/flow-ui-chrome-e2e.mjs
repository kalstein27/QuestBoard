// Real Chrome UI regression against disposable SQLite + isolated web server.
// No existing QuestBoard data, browser profile, or managed MCP is touched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
    "--headless=new","--disable-gpu","--disable-extensions","--disable-background-networking",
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
  } finally {
    if(measuredPort===undefined)delete process.env.QUESTBOARD_PORT;
    else process.env.QUESTBOARD_PORT=measuredPort;
  }
  console.log(JSON.stringify({status:"FLOW_UI_CHROME_PASS",initialFlowVisibleMs,firstVisibleWhileCodeMapLoading,refreshVisible,spinnerModes,result,locked,moved,
    resized:{width:resized.width,height:resized.height},groupHeader,goalView,groupCollision,
    capture:{source:capture.geometry.source,cards:capture.cards.length,groups:capture.groups.length},
    afterWheel,readability,scrolled,touch,disposableFixture:true},null,2));
} finally {
  if(ws)try{ws.close()}catch{}
  if(chrome?.pid)try{process.kill(-chrome.pid,"SIGKILL")}catch{try{chrome.kill("SIGKILL")}catch{}}
  if(server)await new Promise(resolve=>server.close(resolve));
  repository.close();
  rmSync(directory,{recursive:true,force:true});
}
