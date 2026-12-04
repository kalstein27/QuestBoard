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
  await cdp.call("Page.navigate",{url:"http://127.0.0.1:"+server.address().port+"/?view=investigation"});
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
