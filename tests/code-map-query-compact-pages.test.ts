import assert from "node:assert/strict";
import test from "node:test";
import { queryCodeGraph } from "../src/application/code-map-query.js";
import { queryCodeSourceSubsystems } from "../src/application/code-map-subsystem-read.js";
import { projectCodeArchitecture } from "../src/application/code-map-projection.js";
import { CODE_GRAPH_SCHEMA_VERSION, PHP_AST_INHERITED_IMPLEMENTATION_EVIDENCE, type CodeGraphSnapshot } from "../src/application/code-intelligence.js";

function graph(count=8): CodeGraphSnapshot {
  const nodes=Array.from({length:count},(_,i)=>({
    id:"n"+i,kind:"method" as const,name:"method"+i,
    canonicalIdentity:"scip:src/mod"+i+"/Service.php#method"+i+"().",
    language:"php",location:{path:"src/mod"+i+"/Service.php",startLine:i+1},
  }));
  return {
    schemaVersion:CODE_GRAPH_SCHEMA_VERSION,projectId:"trace-page",
    rootPath:"/tmp/trace-page",indexedAt:"2026-11-03T00:00:00Z",
    nodes, relations: Array.from({length:count-1},(_,i)=>({
      id:"r"+i,kind:"calls" as const,from:nodes[i]!.id,to:nodes[i+1]!.id,confidence:1,
      evidence:[{location:{path:nodes[i]!.location.path,startLine:i+10},
        receiverClass:"Domain\\Repository"+i,label:"AST proven class"}],
    })),
  };
}

test("rev4 dispatch walks incoming service -> handler -> contract -> entry and outgoing in reverse", () => {
  const g = graph(11);
  g.relations = [
    {id:"boot-entry",kind:"calls",from:"n0",to:"n1",confidence:1},
    {id:"entry-contract",kind:"calls",from:"n1",to:"n2",confidence:1,evidence:[{location:{path:"public/index.php",startLine:12}}]},
    {id:"foo-contract",kind:"implements",from:"n3",to:"n2",confidence:1},
    {id:"bar-contract",kind:"implements",from:"n4",to:"n2",confidence:1},
    {id:"foo-service",kind:"calls",from:"n3",to:"n5",confidence:1},
    {id:"service-leaf",kind:"calls",from:"n5",to:"n6",confidence:1},
    {id:"manual:bad",kind:"calls",from:"n8",to:"n2",confidence:1},
    {id:"stale-call",kind:"calls",from:"n9",to:"n2",confidence:1,provenance:[{providerId:"scip-php",freshness:"stale"}]},
    {id:"manual:impl",kind:"implements",from:"n10",to:"n2",confidence:1},
  ];
  const before = JSON.stringify(g);
  const run = (nodeId:string, direction:"incoming"|"outgoing"|"both", depth:number, compact:boolean) => {
    const input = {operation:"call_trace" as const,nodeId,direction,depth,compact,limit:100};
    const raw = queryCodeGraph(g,"scip-php",input);
    const expanded = queryCodeGraph(g,"scip-php",{...input,includeImplementations:true});
    assert.equal(raw.operation,"call_trace");
    assert.equal(expanded.operation,"call_trace");
    const {dispatchTrace,dispatchNavigation,...rawFields} = expanded;
    assert.ok(dispatchNavigation);
    assert.deepEqual(rawFields,raw,"no raw result, count, ordering or cap changes");
    assert.ok(dispatchTrace);
    return dispatchTrace;
  };
  for (const compact of [true,false]) {
    const incoming = run("n5","incoming",2,compact);
    const entry = incoming.paths.find(p=>p.relatedNode.id==="n1");
    assert.ok(entry);
    assert.equal(entry.callDepth,2);
    assert.deepEqual(entry.steps.map(s=>s.kind==="call"?[s.relation.id,s.relation.from,s.relation.to]:[s.from,s.to,s.relationshipIds]),[
      ["foo-service","n3","n5"],["n3","n2",["foo-contract"]],["entry-contract","n1","n2"],
    ]);
    const source = entry.steps[2];
    assert.ok(source?.kind==="call");
    assert.deepEqual(source.relation.evidence,[{path:"public/index.php",line:12}]);
    assert.ok(!incoming.paths.some(p=>["n0","n4","n8","n9","n10"].includes(p.relatedNode.id)));
    assert.ok(run("n5","incoming",3,compact).paths.some(p=>p.relatedNode.id==="n0"));
    const outgoing = run("n1","outgoing",2,compact);
    assert.ok(outgoing.paths.some(p=>p.relatedNode.id==="n5"&&p.callDepth===2));
    assert.ok(outgoing.paths.some(p=>p.relatedNode.id==="n4"));
    assert.ok(!outgoing.paths.some(p=>["n6","n10"].includes(p.relatedNode.id)));
    assert.ok(!run("n3","both",4,compact).paths.some(p=>p.relatedNode.id==="n4"));
  }
  const callers = queryCodeGraph(g,"scip-php",{operation:"relations",nodeId:"n3",semantic:"callers",includeImplementations:true});
  assert.equal(callers.operation,"relations");
  assert.equal(callers.totalCount,0);
  assert.deepEqual(callers.entries,[]);
  assert.ok(callers.dispatchTrace?.paths.some(p=>p.relatedNode.id==="n1"&&p.callDepth===1));
  const callees = queryCodeGraph(g,"scip-php",{operation:"relations",nodeId:"n1",semantic:"callees",includeImplementations:true,compact:true});
  assert.equal(callees.operation,"relations");
  assert.equal(callees.totalCount,1);
  assert.deepEqual(callees.dispatchTrace?.paths.map(p=>p.relatedNode.id),["n3","n4"]);
  assert.equal(JSON.stringify(g),before);
});

test("rev4 independent dispatch pagination retrieves 252 implementations despite one raw edge",()=>{
  const g=graph(254);
  g.relations=[
    {id:"entry-contract",kind:"calls",from:"n0",to:"n1",confidence:1},
    ...g.nodes.slice(2).map(n=>({id:"impl-"+n.id,kind:"implements" as const,from:n.id,to:"n1",confidence:1})),
  ];
  const input={operation:"call_trace" as const,nodeId:"n0",direction:"outgoing" as const,depth:1,compact:true,includeImplementations:true,limit:100};
  const run=(options:Partial<typeof input>&{dispatchOffset?:number;expectedDispatchSetId?:string;expectedSnapshotId?:string;expectedSourceIndexedAt?:string;offset?:number;expectedRelationSetId?:string}={})=>{
    const r=queryCodeGraph(g,"scip-php",{...input,...options});
    assert.equal(r.operation,"call_trace");
    assert.ok(r.dispatchTrace);
    return r;
  };
  const first=run(), firstTrace=first.dispatchTrace!;
  assert.equal(first.hasMore,false);
  assert.equal(first.totalCount,1);
  assert.equal(firstTrace.returnedCount,100);
  assert.equal(firstTrace.hasMore,true);
  const pins={expectedSnapshotId:"native-fixture",expectedSourceIndexedAt:g.indexedAt,expectedDispatchSetId:firstTrace.dispatchSetId};
  assert.throws(()=>run({dispatchOffset:100}),/dispatch continuation requires/);
  assert.throws(()=>run({...pins,dispatchOffset:100,depth:2}),/dispatch result set changed/);
  assert.throws(()=>run({...pins,dispatchOffset:100,nodeId:"n1"}),/dispatch result set changed/);
  g.relations=[...g.relations].reverse();
  const second=run({...pins,dispatchOffset:firstTrace.nextOffset!,limit:73}).dispatchTrace!;
  g.relations=[...g.relations,{id:"manual:extra",kind:"calls",from:"n0",to:"n253",confidence:1}];
  const third=run({...pins,dispatchOffset:second.nextOffset!}).dispatchTrace!;
  assert.equal(third.hasMore,false);
  const ids=[...firstTrace.paths,...second.paths,...third.paths].map(p=>p.relatedNode.id);
  assert.equal(ids.length,252);
  assert.equal(new Set(ids).size,252);
  assert.deepEqual(new Set(ids),new Set(g.nodes.slice(2).map(n=>n.id)));
  const overlayRaw=run();
  const pageOnDifferentRawOffset=run({...pins,dispatchOffset:0,offset:1,expectedRelationSetId:overlayRaw.relationSetId!}).dispatchTrace!;
  assert.deepEqual(pageOnDifferentRawOffset,firstTrace);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,includeImplementations:false,dispatchOffset:1}),/dispatch paging requires/);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{operation:"relations",nodeId:"n2",semantic:"callers",receiverClass:"Foo",includeImplementations:true}),/query possible dispatch separately/);
});

test("rev4 contextual dispatch retains receiver evidence without following unrelated overrides",()=>{
  const g=graph(7);
  g.relations=[
    {id:"entry-contract",kind:"calls",from:"n0",to:"n1",confidence:1},
    {id:"context",kind:"implements",from:"n2",to:"n1",confidence:1,
      evidence:[{location:{path:"src/Concrete.php"},label:PHP_AST_INHERITED_IMPLEMENTATION_EVIDENCE,receiverClass:"Domain\\Concrete"}]},
    {id:"unrelated-override",kind:"overrides",from:"n3",to:"n2",confidence:1},
    {id:"shared-service",kind:"calls",from:"n2",to:"n4",confidence:1},
    {id:"unrelated-service",kind:"calls",from:"n3",to:"n5",confidence:1},
    {id:"cycle",kind:"calls",from:"n4",to:"n0",confidence:1},
  ];
  const result=queryCodeGraph(g,"scip-php",{operation:"call_trace",nodeId:"n0",direction:"outgoing",depth:4,limit:100,includeImplementations:true});
  assert.equal(result.operation,"call_trace");
  const paths=result.dispatchTrace!.paths;
  assert.deepEqual(paths.map(p=>p.relatedNode.id),["n2","n4","n1"]);
  const bridge=paths[0]!.steps[1];
  assert.ok(bridge?.kind==="possible_dispatch");
  assert.deepEqual(bridge.receiverContexts,["Domain\\Concrete"]);
  assert.ok(!paths.some(p=>["n3","n5"].includes(p.relatedNode.id)));
  const reverse=queryCodeGraph(g,"scip-php",{operation:"call_trace",nodeId:"n3",direction:"incoming",depth:4,includeImplementations:true});
  assert.equal(reverse.operation,"call_trace");
  assert.ok(!reverse.dispatchTrace!.paths.some(p=>["n1","n0"].includes(p.relatedNode.id)));
});

test("rev4 dispatch work budget is independent of mutable manual overlays",()=>{
  const g=graph(5);
  g.relations=[
    {id:"entry",kind:"calls",from:"n0",to:"n1",confidence:1},
    {id:"impl",kind:"implements",from:"n2",to:"n1",confidence:1},
    {id:"service",kind:"calls",from:"n2",to:"n3",confidence:1},
  ];
  const input={operation:"call_trace" as const,nodeId:"n0",direction:"outgoing" as const,depth:2,compact:true,includeImplementations:true,limit:100};
  const first=queryCodeGraph(g,"scip-php",input);
  assert.equal(first.operation,"call_trace");
  assert.deepEqual(first.dispatchTrace!.paths.map(p=>p.relatedNode.id),["n2","n3"]);
  const extra=Array.from({length:50000},(_,i)=>({id:"manual:"+i,kind:"calls" as const,from:"n0",to:"n4",confidence:1}));
  g.relations=[...g.relations,...extra];
  const overlaid=queryCodeGraph(g,"scip-php",input);
  assert.equal(overlaid.operation,"call_trace");
  assert.deepEqual(overlaid.dispatchTrace,first.dispatchTrace);
  // Native transitions still consume the explicit work budget.
  g.relations=g.relations.map(r=>r.id.startsWith("manual:")?{...r,id:"native:"+r.id}:r);
  const bounded=queryCodeGraph(g,"scip-php",input);
  assert.equal(bounded.operation,"call_trace");
  assert.ok(bounded.dispatchTrace!.reasons.includes("work_cap"));
  assert.equal(bounded.dispatchTrace!.truncated,true);
});

test("rev4 dispatch hierarchy and pagination caps are explicit",()=>{
  const g=graph(8);
  g.relations=g.nodes.slice(1).map((n,i)=>({id:"hierarchy-"+i,kind:"overrides" as const,from:n.id,to:g.nodes[i]!.id,confidence:1}));
  const input={operation:"call_trace" as const,nodeId:"n0",direction:"outgoing" as const,depth:1,compact:true,includeImplementations:true,limit:100};
  const result=queryCodeGraph(g,"scip-php",input);
  assert.equal(result.operation,"call_trace");
  assert.deepEqual(result.dispatchTrace!.paths.map(p=>p.relatedNode.id),["n1","n2","n3","n4"]);
  assert.deepEqual(result.dispatchTrace!.reasons,["hierarchy_depth_cap"]);
  assert.equal(result.dispatchTrace!.truncated,true);
  assert.equal(result.dispatchTrace!.hasMore,false);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,dispatchOffset:20001}),/dispatchOffset must be/);
});

test("P2-3 compact facts retain fresh, stale, manual and unknown provenance without inventing certainty",()=>{
  const g=graph(5);
  const fresh={providerId:"scip-php",fidelity:"semantic-call" as const,freshness:"fresh" as const};
  const stale={providerId:"scip-php",fidelity:"semantic-call" as const,freshness:"stale" as const};
  const manual={providerId:"manual",freshness:"fresh" as const};
  g.nodes=g.nodes.map((n,i)=>i===0?{...n,provenance:[fresh]}:i===1?{...n,provenance:[stale]}:n);
  g.relations=g.relations.map((r,i)=>i===0?{...r,confidence:0.7,provenance:[fresh,stale]}:
    i===1?{...r,provenance:[stale]}:i===2?{...r,id:"manual:call",provenance:[manual]}:r);
  for(const operation of ["relations","neighborhood","call_trace"] as const){
    const result=queryCodeGraph(g,"scip-php",{operation,nodeId:"n0",direction:"outgoing",depth:4,limit:20,compact:true});
    assert.ok(result.operation==="relations"||result.operation==="neighborhood"||result.operation==="call_trace");
    assert.deepEqual(result.compactNodes?.find(n=>n.id==="n0")?.provenance,[fresh]);
    assert.deepEqual(result.compactNodes?.find(n=>n.id==="n1")?.provenance,[stale]);
    const edge=result.compactRelations?.find(r=>r.id==="r0");
    assert.deepEqual(edge?.provenance,[fresh,stale]);
    assert.equal(edge?.confidence,0.7);
    assert.equal(edge?.kind,"calls");
    if(operation!=="relations"){
      assert.deepEqual(result.compactRelations?.find(r=>r.id==="r1")?.provenance,[stale]);
      assert.deepEqual(result.compactRelations?.find(r=>r.id==="manual:call")?.provenance,[manual]);
      assert.equal(result.compactRelations?.find(r=>r.id==="r3")?.provenance,undefined);
    }
  }
});

test("B1: compact call trace pages use exact snapshot pinning with stable offsets",()=>{
  const g=graph();
  const page0=queryCodeGraph(g,"scip-php",{
    operation:"call_trace",nodeId:"n0",direction:"outgoing",depth:4,limit:2,
    compact:true,offset:0,
  });
  assert.equal(page0.operation,"call_trace");
  assert.equal(page0.compact,true);
  assert.equal(page0.offset,0);
  assert.equal(page0.hasMore,true);
  assert.equal(page0.nextOffset,2);
  assert.equal(page0.totalCountLowerBound,3);
  assert.ok(page0.relationSetId);
  assert.equal(page0.nodes.length,0);
  assert.equal(page0.relations.length,0);
  assert.deepEqual(page0.compactRelations?.map(r=>r.from),["n0","n1"]);
  assert.equal(page0.compactRelations?.[0]?.evidence[0]?.receiverClass,"Domain\\Repository0");
  assert.ok(JSON.stringify(page0).length < JSON.stringify({
    ...page0,compact:false,compactNodes:undefined,compactRelations:undefined,
    nodes:g.nodes,relations:g.relations,
  }).length);
  const page1=queryCodeGraph(g,"scip-php",{
    operation:"call_trace",nodeId:"n0",direction:"outgoing",depth:4,limit:2,
    compact:true,offset:2,expectedSnapshotId:"exact-snapshot",expectedSourceIndexedAt:g.indexedAt,expectedRelationSetId:page0.relationSetId!,
  });
  assert.equal(page1.operation,"call_trace");
  assert.deepEqual(page1.compactRelations?.map(r=>r.from),["n2","n3"]);
  assert.equal(page1.hasMore,false);
  const legacy=queryCodeGraph(g,"scip-php",{
    operation:"call_trace",nodeId:"n0",direction:"outgoing",depth:4,limit:2,
  });
  assert.equal(legacy.operation,"call_trace");
  assert.equal(legacy.relations.length,1, "legacy node cap remains unchanged");
  assert.equal(legacy.compact,undefined);
});

test("C1 exact call trace count preserves page order and excludes non-call and non-local facts",()=>{
  const g=graph(9);
  g.nodes=g.nodes.map(n=>n.id==="n6"?{...n,canonicalIdentity:"scip-external:vendor"}:n.id==="n7"?{...n,location:{path:"../outside.php"}}:n);
  const call=(id:string,from:string,to:string)=>({id,from,to,kind:"calls" as const,confidence:1});
  g.relations=[
    call("ab","n0","n1"),call("ac","n0","n2"),call("bc","n1","n2"),
    call("ba","n1","n0"),call("cd","n2","n3"),call("self","n0","n0"),
    call("da","n3","n0"),call("de","n3","n4"),call("ef","n4","n5"),
    call("external","n0","n6"),call("outside","n0","n7"),call("missing","n0","absent"),
    call("externalBridge","n6","n8"),call("outsideBridge","n7","n8"),
    {...call("nonCall","n0","n8"),kind:"implements" as const},
    call("ab","n0","n1"),
  ];
  const base={operation:"call_trace" as const,nodeId:"n0",compact:true,limit:2};
  // Independent expected sets: cycles/self-loop count once by ID, and
  // endpoints beyond the requested expansion depth are never expanded.
  const cases=[
    {direction:"outgoing" as const,depth:1,ids:["ab","ac","self"]},
    {direction:"outgoing" as const,depth:2,ids:["ab","ac","bc","ba","cd","self"]},
    {direction:"outgoing" as const,depth:4,ids:["ab","ac","bc","ba","cd","self","da","de","ef"]},
    {direction:"incoming" as const,depth:1,ids:["ba","da","self"]},
    {direction:"incoming" as const,depth:2,ids:["ba","da","self","ab","cd"]},
    {direction:"both" as const,depth:1,ids:["ab","ac","ba","da","self"]},
    {direction:"both" as const,depth:2,ids:["ab","ac","bc","ba","cd","da","de","self"]},
  ];
  for(const {direction,depth,ids} of cases){
    const input={...base,direction,depth};
    const first=queryCodeGraph(g,"scip-php",input);
    assert.equal(first.operation,"call_trace");
    let offset=0;
    const seen:string[]=[];
    while(true){
      const pins={offset,expectedSnapshotId:"stable",expectedSourceIndexedAt:g.indexedAt,expectedRelationSetId:first.relationSetId!};
      const bounded=queryCodeGraph(g,"scip-php",{...input,...pins});
      const exact=queryCodeGraph(g,"scip-php",{...input,...pins,includeTotalCount:true});
      assert.equal(bounded.operation,"call_trace");assert.equal(exact.operation,"call_trace");
      assert.equal(exact.totalCount,ids.length);
      assert.deepEqual(exact.compactRelations,bounded.compactRelations);
      assert.deepEqual(exact.compactNodes,bounded.compactNodes);
      assert.equal(exact.hasMore,bounded.hasMore);
      assert.equal(exact.nextOffset,bounded.nextOffset);
      assert.equal(bounded.totalCount,bounded.hasMore?null:ids.length);
      assert.equal(bounded.totalCountLowerBound,Math.min(ids.length,offset+input.limit+1));
      assert.equal(exact.totalCountLowerBound,ids.length);
      seen.push(...exact.compactRelations!.map(r=>r.id));
      if(!exact.hasMore)break;
      offset=exact.nextOffset!;
    }
    assert.deepEqual(seen.sort(),ids.sort());
    const beyond=queryCodeGraph(g,"scip-php",{...input,offset:50,expectedSnapshotId:"stable",expectedSourceIndexedAt:g.indexedAt,expectedRelationSetId:first.relationSetId!,includeTotalCount:true});
    assert.equal(beyond.operation,"call_trace");assert.equal(beyond.totalCount,ids.length);
    assert.equal(beyond.returnedCount,0);assert.equal(beyond.hasMore,false);
  }
  const empty=queryCodeGraph(g,"scip-php",{...base,nodeId:"n8",direction:"outgoing",includeTotalCount:true});
  assert.equal(empty.operation,"call_trace");assert.equal(empty.totalCount,0);
  const legacy=queryCodeGraph(g,"scip-php",{operation:"call_trace",nodeId:"n0",direction:"outgoing",depth:1,limit:2});
  assert.equal(legacy.operation,"call_trace");assert.equal(legacy.totalCount,null);
  assert.equal(legacy.totalCountLowerBound,3);
  const verbose=queryCodeGraph(g,"scip-php",{operation:"call_trace",nodeId:"n0",direction:"outgoing",depth:1,limit:2,includeTotalCount:true});
  assert.equal(verbose.operation,"call_trace");assert.equal(verbose.totalCount,3);assert.equal(verbose.relations.length,2);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{operation:"relations",nodeId:"n0",includeTotalCount:true}),/only for call_trace/);
});

test("B1: continuation refuses unpinned and changed snapshots and bad offsets",()=>{
  const g=graph();
  const base={operation:"call_trace" as const,nodeId:"n0",direction:"outgoing" as const,depth:3,limit:2,compact:true};
  const first=queryCodeGraph(g,"scip-php",base);
  assert.equal(first.operation,"call_trace");
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...base,offset:2}),/requires expectedSnapshotId/);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{
    ...base,offset:2,expectedSnapshotId:"stable",expectedSourceIndexedAt:"yesterday",expectedRelationSetId:first.relationSetId!,
  }),/indexedAt changed/);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...base,offset:-1}),/offset must be/);
});
 
test("call_trace continuation rejects changed overlay and normalized query without a new native snapshot",()=>{
  const g=graph(5);
  const call=(id:string,to:string)=>({id,from:"n0",to,kind:"calls" as const,confidence:1});
  g.relations=[call("b","n2"),call("c","n3"),call("d","n4")];
  const input={operation:"call_trace" as const,nodeId:"n0",direction:"outgoing" as const,depth:1,limit:2,compact:true};
  const first=queryCodeGraph(g,"scip-php",input);
  assert.equal(first.operation,"call_trace");
  const pins={offset:2,expectedSnapshotId:"stable",expectedSourceIndexedAt:g.indexedAt,expectedRelationSetId:first.relationSetId!};
  assert.deepEqual(first.compactRelations?.map(r=>r.id),["b","c"]);
  const next=queryCodeGraph(g,"scip-php",{...input,...pins});
  assert.equal(next.operation,"call_trace");
  assert.deepEqual(next.compactRelations?.map(r=>r.id),["d"]);
  assert.equal(next.totalCountLowerBound,3);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,offset:2,expectedSnapshotId:"stable",expectedSourceIndexedAt:g.indexedAt}),/requires.*expectedRelationSetId/);
  for(const change of [{nodeId:"n2"},{direction:"both" as const},{depth:2}]){
    assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,...pins,...change}),/result set changed/);
  }
  g.relations=[...g.relations,{...call("manual:read","n1"),kind:"reads"}];
  assert.deepEqual(queryCodeGraph(g,"scip-php",{...input,...pins}),next);
  g.relations=[...g.relations,call("manual:a","n1")];
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,...pins}),/result set changed/);
  const restarted=queryCodeGraph(g,"scip-php",input);
  assert.equal(restarted.operation,"call_trace");
  assert.deepEqual(restarted.compactRelations?.map(r=>r.id),["manual:a","b"]);
  const restartedPins={...pins,expectedRelationSetId:restarted.relationSetId!};
  const tail=queryCodeGraph(g,"scip-php",{...input,...restartedPins});
  assert.equal(tail.operation,"call_trace");
  assert.deepEqual(tail.compactRelations?.map(r=>r.id),["c","d"]);
  assert.equal(tail.totalCount,4);
  assert.equal(tail.totalCountLowerBound,4);
  g.relations=g.relations.map(r=>r.id==="manual:a"?{...r,confidence:0.5}:r);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,...restartedPins}),/result set changed/);
  g.relations=g.relations.filter(r=>r.id!=="manual:a");
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,...restartedPins}),/result set changed/);
});

test("C3 dispatch navigation separates original calls from explicit method implementation paths",()=>{
  const g=graph(9);
  // n0 calls the contract n1; n2 and n3 implement/override it.
  // n2 calls n4. n5 merely has the same name; n6/n7 are manual/stale candidates.
  g.nodes=g.nodes.map(n=>n.id==="n5"?{...n,name:"method1"}:n);
  g.relations=[
    {id:"contract-call",kind:"calls",from:"n0",to:"n1",confidence:1,evidence:[{location:{path:"src/mod0/Service.php",startLine:10}}]},
    {id:"implementation",kind:"implements",from:"n2",to:"n1",confidence:1},
    {id:"override",kind:"overrides",from:"n3",to:"n2",confidence:1},
    {id:"implementation-call",kind:"calls",from:"n2",to:"n4",confidence:1},
    {id:"manual:impl",kind:"overrides",from:"n6",to:"n1",confidence:1},
    {id:"stale-impl",kind:"overrides",from:"n7",to:"n1",confidence:1,provenance:[{providerId:"scip-php",freshness:"stale"}]},
    {id:"unrelated-reference",kind:"depends_on",from:"n8",to:"n1",confidence:1},
  ];
  const before=JSON.stringify(g);
  const input={operation:"call_trace" as const,nodeId:"n0",direction:"outgoing" as const,depth:3,limit:20};
  const plain=queryCodeGraph(g,"scip-php",input);
  const expanded=queryCodeGraph(g,"scip-php",{...input,includeImplementations:true});
  assert.equal(plain.operation,"call_trace");
  assert.equal(expanded.operation,"call_trace");
  assert.equal(plain.dispatchNavigation,undefined);
  assert.deepEqual(expanded.nodes,plain.nodes);
  assert.deepEqual(expanded.relations,plain.relations);
  const nav=expanded.dispatchNavigation!;
  assert.equal(nav.interpretation,"possible_dispatch_not_confirmed_calls");
  assert.deepEqual(nav.candidates.map(c=>[c.anchorNodeId,c.relatedNode.id,c.relationshipIds]),[
    ["n1","n2",["implementation"]],["n1","n3",["implementation","override"]],
  ]);
  assert.deepEqual(nav.candidates[0]?.relatedCalls.map(c=>[c.id,c.from,c.to]),[["implementation-call","n2","n4"]]);
  assert.equal(nav.truncated,false);
  const reverse=queryCodeGraph(g,"scip-php",{operation:"call_trace",nodeId:"n3",direction:"incoming",compact:true,includeImplementations:true,limit:20});
  assert.equal(reverse.operation,"call_trace");
  assert.deepEqual(reverse.compactRelations,[]);
  assert.deepEqual(reverse.dispatchNavigation?.candidates.map(c=>[c.relatedNode.id,c.direction,c.relationshipIds]),[
    ["n2","declaration",["override"]],["n1","declaration",["override","implementation"]],
  ]);
  assert.deepEqual(reverse.dispatchNavigation?.candidates[1]?.relatedCalls.map(c=>[c.from,c.to,c.evidence[0]?.line]),[["n0","n1",10]]);
  const bounded=queryCodeGraph(g,"scip-php",{operation:"call_trace",nodeId:"n1",direction:"outgoing",compact:true,includeImplementations:true,limit:1});
  assert.equal(bounded.operation,"call_trace");
  assert.equal(bounded.dispatchNavigation?.candidates.length,1);
  assert.equal(bounded.dispatchNavigation?.truncated,true);
  assert.equal(JSON.stringify(g),before);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{operation:"relations",nodeId:"n1",includeImplementations:true}),/only for call_trace/);
});

test("C3 dispatch navigation bounds hierarchy cycles and related call samples",()=>{
  const g=graph(8);
  g.relations=[
    {id:"a",kind:"overrides",from:"n1",to:"n0",confidence:1},
    {id:"b",kind:"overrides",from:"n0",to:"n1",confidence:1},
    ...g.nodes.slice(2).map(n=>({id:"call-"+n.id,kind:"calls" as const,from:"n1",to:n.id,confidence:1})),
  ];
  const result=queryCodeGraph(g,"scip-php",{operation:"call_trace",nodeId:"n0",direction:"outgoing",compact:true,includeImplementations:true,limit:2});
  assert.equal(result.operation,"call_trace");
  assert.equal(result.dispatchNavigation?.candidates.length,1);
  assert.equal(result.dispatchNavigation?.candidates[0]?.relatedCalls.length,2);
  assert.equal(result.dispatchNavigation?.candidates[0]?.relatedCallsTruncated,true);
  assert.equal(result.dispatchNavigation?.truncated,false);
  assert.deepEqual(result.compactRelations,[]);
});

test("C1 relations page all 237 callers exactly once, pin filters and manual edges",()=>{
  const g=graph(238);
  g.relations=g.nodes.slice(1).map((n,i)=>({id:"caller"+i,kind:"calls",from:n.id,to:"n0",confidence:1}));
  const input={operation:"relations" as const,nodeId:"n0",semantic:"callers" as const,limit:100};
  const first=queryCodeGraph(g,"scip-php",input);
  assert.equal(first.operation,"relations");
  assert.equal(first.totalCount,237);
  assert.equal(first.returnedCount,100);
  assert.equal(first.nextOffset,100);
  const pins={expectedSnapshotId:"exact-snapshot",expectedSourceIndexedAt:g.indexedAt,expectedRelationSetId:first.relationSetId};
  const next=queryCodeGraph(g,"scip-php",{...input,...pins,offset:100,compact:true});
  assert.equal(next.operation,"relations");
  assert.equal(next.entries.length,0);
  assert.equal(next.compactNodes?.length,101);
  assert.equal(next.nextOffset,200);
  const last=queryCodeGraph(g,"scip-php",{...input,...pins,offset:200});
  assert.equal(last.operation,"relations");
  assert.equal(last.returnedCount,37);
  assert.equal(last.hasMore,false);
  const ids=[...first.entries.map(e=>e.relation.id),...next.compactRelations!.map(e=>e.id),...last.entries.map(e=>e.relation.id)];
  assert.equal(new Set(ids).size,237);
  assert.deepEqual(new Set(ids),new Set(g.relations.map(r=>r.id)));
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,offset:100}),/requires expectedSnapshotId/);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,...pins,offset:-1}),/offset must be/);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,...pins,expectedSourceIndexedAt:"old",offset:100}),/indexedAt changed/);
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,...pins,semantic:"callees",offset:100}),/result set changed/);
  g.relations=[...g.relations,{id:"manual:new",kind:"calls",from:"n1",to:"n0",confidence:1}];
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,...pins,offset:100}),/result set changed/);
});

test("P1 relation pages reject a same-ID manual endpoint mutation even when order is unchanged",()=>{
  const g=graph(4);
  g.relations=[
    {id:"manual:stable",kind:"calls",from:"n0",to:"n1",confidence:1},
    {id:"other",kind:"calls",from:"n0",to:"n3",confidence:1},
  ];
  const input={operation:"relations" as const,nodeId:"n0",semantic:"callees" as const,limit:1};
  const first=queryCodeGraph(g,"scip-php",input);
  assert.equal(first.operation,"relations");
  g.relations=[{...g.relations[0]!,to:"n2"},g.relations[1]!];
  assert.throws(()=>queryCodeGraph(g,"scip-php",{...input,offset:1,
    expectedSnapshotId:"exact",expectedSourceIndexedAt:g.indexedAt,
    expectedRelationSetId:first.relationSetId}),/result set changed/);
});

test("C2 compact preserves relation kinds, filtered evidence counts, external nodes and raw drill-down",()=>{
  const g=graph(3);
  const original=g.relations[0]!;
  g.relations=[{...original,evidence:Array.from({length:12},(_,i)=>({
    location:{path:"src/mod0/Service.php",startLine:10+i},receiverClass:i<10?"Domain\\Repository":"Other",
    label:"long source evidence description ".repeat(20),
  }))},...g.relations.slice(1)];
  const input={operation:"relations" as const,nodeId:"n1",semantic:"callers" as const,receiverClass:"Domain\\Repository"};
  const full=queryCodeGraph(g,"scip-php",input);
  const short=queryCodeGraph(g,"scip-php",{...input,compact:true});
  assert.equal(full.operation,"relations");
  assert.equal(short.operation,"relations");
  assert.equal(short.node,undefined);
  assert.equal(short.totalCount,1);
  assert.equal(short.relationSetId,full.relationSetId);
  assert.equal(short.callersMayBeIncomplete,true);
  assert.equal(short.compactRelations?.[0]?.id,original.id);
  assert.equal(short.compactRelations?.[0]?.kind,"calls");
  assert.equal(short.compactRelations?.[0]?.evidenceCount,10);
  assert.equal(short.compactRelations?.[0]?.evidence.length,8);
  assert.equal(short.compactRelations?.[0]?.evidenceTruncated,true);
  assert.equal(full.entries[0]?.relation.evidence?.length,10);
  assert.ok(JSON.stringify(short).length<JSON.stringify(full).length);
  assert.ok(!JSON.stringify(short).includes("canonicalIdentity"));
  g.nodes=[...g.nodes,{id:"external",kind:"interface",name:"Contract",canonicalIdentity:"scip-external:Contract"}];
  g.relations=[...g.relations,{id:"implements",kind:"implements",from:"n1",to:"external",confidence:1}];
  const neighborhoodInput={operation:"neighborhood" as const,nodeId:"n1",direction:"both" as const,limit:10};
  const neighborhood=queryCodeGraph(g,"scip-php",neighborhoodInput);
  const compact=queryCodeGraph(g,"scip-php",{...neighborhoodInput,compact:true});
  assert.equal(neighborhood.operation,"neighborhood");
  assert.equal(compact.operation,"neighborhood");
  assert.deepEqual(compact.nodes,[]);
  assert.deepEqual(compact.relations,[]);
  assert.deepEqual(compact.compactNodes?.map(n=>n.id),neighborhood.nodes.map(n=>n.id));
  assert.deepEqual(compact.compactRelations?.map(r=>[r.id,r.kind]),neighborhood.relations.map(r=>[r.id,r.kind]));
  assert.equal(compact.compactNodes?.find(n=>n.id==="external")?.path,undefined);
  assert.ok(JSON.stringify(compact).length<JSON.stringify(neighborhood).length);
});

test("B2: 24 subsystem page can omit notableNodes without changing page identity or counts",()=>{
  const nodes=Array.from({length:24},(_,i)=>({
    id:"sub"+i,kind:"function" as const,name:"entry"+i,
    canonicalIdentity:"scip:src/mod"+i+"/worker.ts#entry"+i,
    language:"typescript",location:{path:"src/mod"+String(i).padStart(2,"0")+"/worker.ts",startLine:1},
  }));
  const g:CodeGraphSnapshot={
    schemaVersion:CODE_GRAPH_SCHEMA_VERSION,projectId:"subsystem-24",
    rootPath:"/tmp/subsystem-24",indexedAt:"2026-11-03T00:00:00Z",
    nodes,relations:nodes.slice(1).map((node,i)=>({
      id:"edge"+i,kind:"calls" as const,from:nodes[i]!.id,to:node.id,confidence:1,
      evidence:[{location:{path:nodes[i]!.location.path,startLine:i+2}}],
    })),
  };
  const compat=projectCodeArchitecture(g);
  const full=queryCodeSourceSubsystems(g,compat,{
    operation:"list_subsystems",limit:24,includeNotableNodes:true,
  });
  const compact=queryCodeSourceSubsystems(g,compat,{
    operation:"list_subsystems",limit:24,includeNotableNodes:false,
  });
  const defaultPage=queryCodeSourceSubsystems(g,compat,{
    operation:"list_subsystems",limit:24,
  });
  assert.equal(compact.operation,"list_subsystems");
  assert.equal(full.operation,"list_subsystems");
  assert.equal(defaultPage.operation,"list_subsystems");
  assert.equal(compact.nodes.length,24);
  assert.equal(full.nodes.length,12,"legacy full-detail page cap remains stable");
  assert.equal(defaultPage.nodes.length,12);
  assert.equal(compact.candidateCount,full.candidateCount);
  assert.deepEqual(compact.nodes.slice(0,full.nodes.length).map(n=>n.id),full.nodes.map(n=>n.id));
  assert.ok(full.nodes.some(n=>n.notableNodes.length>0));
  assert.ok(compact.nodes.every(n=>n.notableNodes.length===0));
  assert.ok(defaultPage.nodes.some(n=>n.notableNodes.length>0));
  assert.ok(compact.nodes.some(n=>n.notableNodesOmitted));
  assert.deepEqual(compact.nodes.slice(0,full.nodes.length).map(n=>{
    const {notableNodes,notableNodesTruncated,notableNodesOmitted,...counts}=n;
    return counts;
  }),full.nodes.map(n=>{
    const {notableNodes,notableNodesTruncated,notableNodesOmitted,...counts}=n;
    return counts;
  }));
  assert.ok(JSON.stringify(compact).length<JSON.stringify(full).length);
});
