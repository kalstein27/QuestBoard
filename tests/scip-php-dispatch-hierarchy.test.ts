import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractPhpLexicalScopes } from "../src/adapters/code-intelligence/php-lexical-scopes.js";
import { normalizeScipGraph, parseScipJsonIndex, type ScipPhpLexicalScope } from "../src/adapters/code-intelligence/scip-normalizer.js";
import { queryCodeGraph } from "../src/application/code-map-query.js";

type Method = { name: string; visibility?: "public" | "protected" | "private"; static?: boolean; abstract?: boolean; missing?: boolean };
type Declaration = { name: string; kind?: "class" | "interface" | "trait" | "enum"; parent?: string; contracts?: string[]; traits?: string[]; methods?: Method[] };
function fixture(declarations: Declaration[]) {
  const scopes = new Map<string, ScipPhpLexicalScope[]>();
  const documents = declarations.map(d => {
    const relativePath = "src/" + d.name + ".php";
    const symbol = "scip-php composer example/app 1.0.0 " + relativePath + "/Domain\\" + d.name + "#";
    const kind = d.kind ?? "class";
    const symbols = [{symbol, displayName:d.name, kind:kind === "interface" ? "Interface" : kind === "enum" ? "Enum" : "Class"}];
    const occurrences = [{symbol,symbolRoles:1,range:[1,6,6+d.name.length]}];
    const entries: ScipPhpLexicalScope[] = [{
      type:"class", className:"Domain\\"+d.name, classKind:kind,
      nameRange:[1,6,1,6+d.name.length], range:[1,0,100,1],
      ancestors:[
        ...(d.parent ? [{className:"Domain\\"+d.parent,relation:"extends" as const}] : []),
        ...(d.contracts??[]).map(name=>({className:"Domain\\"+name,relation:"implements" as const})),
        ...(d.traits??[]).map(name=>({className:"Domain\\"+name,relation:"trait" as const})),
      ],
    }];
    for (const [i,m] of (d.methods??[]).entries()) {
      const line=2+i, method=symbol+m.name+"().";
      entries.push({type:"method",className:"Domain\\"+d.name,name:m.name,
        range:[line,0,line,80],nameRange:[line,20,line,20+m.name.length],
        ...(m.visibility ? {visibility:m.visibility} : {}),
        isStatic:m.static??false,isConcretePublic:m.visibility==="public" && !m.abstract && kind!=="interface"});
      if(!m.missing){
        symbols.push({symbol:method,displayName:m.name,kind:"Method"});
        occurrences.push({symbol:method,symbolRoles:1,range:[line,20,20+m.name.length]});
      }
    }
    scopes.set(relativePath,entries);
    return {relativePath,language:"php",symbols,occurrences};
  });
  const graph=normalizeScipGraph({projectId:"dispatch-regression",rootPath:"/tmp/dispatch-regression",
    indexedAt:"2026-12-02T00:00:00Z",providerId:"scip-php",
    index:parseScipJsonIndex({documents}),phpLexicalScopes:scopes});
  function method(owner:string,name:string){
    const node=graph.nodes.find(n=>n.kind==="method" && n.location?.path==="src/"+owner+".php" && n.name===name);
    assert.ok(node,owner+"::"+name);return node.id;
  }
  function related(owner:string,name:string,direction:"outgoing"|"incoming"="outgoing"){
    const result=queryCodeGraph(graph,"scip-php",{operation:"call_trace",nodeId:method(owner,name),direction,compact:true,includeImplementations:true,limit:100});
    assert.equal(result.operation,"call_trace");
    assert.deepEqual(result.compactRelations,[],"dispatch must not invent raw calls");
    return result.dispatchNavigation!.candidates;
  }
  return {graph,method,related};
}
const pub=(name:string):Method=>({name,visibility:"public"});

test("PHP dispatch: private and unknown declarations do not create overrides; protected/public across intermediate classes do",()=>{
  const f=fixture([
    {name:"Base",methods:[{name:"hidden",visibility:"private"},{name:"unknown"},{name:"work",visibility:"protected"},pub("run"),{name:"staticMismatch",visibility:"public",static:true},pub("__construct")]},
    {name:"Middle",parent:"Base"},
    {name:"Child",parent:"Middle",methods:[pub("hidden"),pub("unknown"),pub("work"),pub("run"),pub("staticMismatch"),pub("__construct")]},
  ]);
  for(const name of ["hidden","unknown","staticMismatch","__construct"]) {
    assert.equal(f.related("Base",name).length,0,name);
  }
  for(const name of ["work","run"]) {
    assert.deepEqual(f.related("Base",name).map(c=>c.relatedNode.id),[f.method("Child",name)]);
  }
});

test("PHP dispatch: inherited implementation retains receiver context and does not leak to unrelated overrides",()=>{
  const f=fixture([
    {name:"Contract",kind:"interface",methods:[pub("handle")]},
    {name:"Shared",methods:[pub("handle")]},
    {name:"Middle",parent:"Shared"},
    {name:"Concrete",parent:"Middle",contracts:["Contract"]},
    {name:"Unrelated",parent:"Shared",methods:[pub("handle")]},
    {name:"TraitImpl",kind:"trait",methods:[pub("handle")]},
    {name:"TraitUser",parent:"Shared",contracts:["Contract"],traits:["TraitImpl"]},
    {name:"Unmatched",parent:"Shared",contracts:["Contract"],methods:[{...pub("handle"),missing:true}]},
  ]);
  const candidates=f.related("Contract","handle");
  assert.deepEqual(candidates.map(c=>[c.relatedNode.id,c.receiverContexts]),[[f.method("Shared","handle"),["Domain\\Concrete"]]]);
  assert.deepEqual(f.related("Shared","handle","incoming").map(c=>[c.relatedNode.id,c.receiverContexts]),[[f.method("Contract","handle"),["Domain\\Concrete"]]]);
  assert.equal(f.related("Unrelated","handle","incoming").some(c=>c.relatedNode.id===f.method("Contract","handle")),false);
});

test("PHP dispatch: direct interface binding remains transitive even when a subclass explicitly repeats the interface",()=>{
  const f=fixture([
    {name:"Contract",kind:"interface",methods:[pub("handle")]},
    {name:"Base",contracts:["Contract"],methods:[pub("handle")]},
    {name:"Repeated",parent:"Base",contracts:["Contract"]},
    {name:"Child",parent:"Base",methods:[pub("handle")]},
  ]);
  const candidates=f.related("Contract","handle");
  assert.deepEqual(candidates.map(c=>c.relatedNode.id),[f.method("Base","handle"),f.method("Child","handle")]);
  assert.equal(candidates[0]?.receiverContexts,undefined);
});

test("PHP dispatch: public abstract interface declaration remains connected to concrete override",()=>{
  const f=fixture([
    {name:"Contract",kind:"interface",methods:[pub("handle")]},
    {name:"Base",contracts:["Contract"],methods:[{...pub("handle"),abstract:true}]},
    {name:"Child",parent:"Base",methods:[pub("handle")]},
  ]);
  assert.ok(f.related("Contract","handle").some(c=>c.relatedNode.id===f.method("Child","handle")));
});

test("PHP dispatch: subclass of contextual implementer has its own proven interface override",()=>{
  const f=fixture([
    {name:"Contract",kind:"interface",methods:[pub("handle")]},
    {name:"Shared",methods:[pub("handle")]},
    {name:"Concrete",parent:"Shared",contracts:["Contract"]},
    {name:"Middle",parent:"Concrete"},
    {name:"Child",parent:"Middle",methods:[pub("handle")]},
    {name:"Unrelated",parent:"Shared",methods:[pub("handle")]},
  ]);
  const ids=f.related("Contract","handle").map(c=>c.relatedNode.id);
  assert.ok(ids.includes(f.method("Child","handle")));
  assert.ok(ids.includes(f.method("Shared","handle")));
  assert.ok(!ids.includes(f.method("Unrelated","handle")));
  assert.ok(f.related("Child","handle","incoming").some(c=>c.relatedNode.id===f.method("Contract","handle")));
});

test("PHP dispatch: enum directly implements interface without guessing trait methods",()=>{
  const f=fixture([
    {name:"Contract",kind:"interface",methods:[pub("handle")]},
    {name:"Choice",kind:"enum",contracts:["Contract"],methods:[pub("handle")]},
    {name:"Unrelated",kind:"enum",methods:[pub("handle")]},
    {name:"Helper",kind:"trait",methods:[pub("handle")]},
    {name:"TraitChoice",kind:"enum",contracts:["Contract"],traits:["Helper"]},
  ]);
  assert.deepEqual(f.related("Contract","handle").map(c=>c.relatedNode.id),[f.method("Choice","handle")]);
  assert.deepEqual(f.related("Choice","handle","incoming").map(c=>c.relatedNode.id),[f.method("Contract","handle")]);
});

test("PHP dispatch: direct descendant implements inherited contract across unrelated trait barrier",()=>{
  const f=fixture([
    {name:"Contract",kind:"interface",methods:[pub("handle")]},
    {name:"Base",contracts:["Contract"],methods:[pub("handle")]},
    {name:"Helper",kind:"trait",methods:[pub("helper")]},
    {name:"Middle",parent:"Base",traits:["Helper"]},
    {name:"Child",parent:"Middle",methods:[pub("handle")]},
    {name:"Sibling",traits:["Helper"],methods:[pub("handle")]},
  ]);
  const candidates=f.related("Contract","handle").map(c=>c.relatedNode.id);
  assert.deepEqual(new Set(candidates),new Set([f.method("Base","handle"),f.method("Child","handle")]));
  assert.equal(candidates.length,2);
  assert.ok(f.related("Child","handle","incoming").some(c=>c.relatedNode.id===f.method("Contract","handle")));
  assert.equal(f.graph.relations.some(r=>r.kind==="overrides" && r.from===f.method("Child","handle")),false);
});

test("PHP AST extraction preserves enum interface declaration and own method modifiers",async t=>{
  const autoload=process.env.QUESTBOARD_TEST_PHP_PARSER_AUTOLOAD;
  if(!autoload){t.skip("Set QUESTBOARD_TEST_PHP_PARSER_AUTOLOAD to a trusted PHP Parser 5 autoload.php");return;}
  const root=mkdtempSync(join(tmpdir(),"questboard-php-enum-dispatch-"));
  try {
    mkdirSync(join(root,"vendor"));
    writeFileSync(join(root,"vendor/autoload.php"),"<?php require "+JSON.stringify(autoload)+";");
    writeFileSync(join(root,"Choice.php"),"<?php\nnamespace Domain;\ninterface Contract { public function handle(): string; }\nenum Choice implements Contract { case A; public function handle(): string { return self::A->name; } }\n");
    const scopes=(await extractPhpLexicalScopes(root,["Choice.php"])).get("Choice.php")!;
    const enm=scopes.find(s=>s.type==="class" && s.className==="Domain\\Choice");
    assert.ok(enm);
    assert.equal(enm.classKind,"enum");
    assert.deepEqual(enm.ancestors,[{className:"Domain\\Contract",relation:"implements"}]);
    const method=scopes.find(s=>s.type==="method" && s.className==="Domain\\Choice" && s.name==="handle");
    assert.ok(method);
    assert.equal(method.visibility,"public");
    assert.equal(method.isConcretePublic,true);
  } finally {rmSync(root,{recursive:true,force:true});}
});
