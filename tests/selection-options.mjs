import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createJiti} from 'jiti';import {initTheme} from '@earendil-works/pi-coding-agent';
import {TuiAltScreen,ProcessTerminal} from '@earendil-works/pi-tui';
const dir=mkdtempSync(join(tmpdir(),'selection-options-'));process.env.PI_CODING_AGENT_DIR=dir;initTheme('dark',false);
const path=join(dir,'pretty-tui.json');writeFileSync(path,JSON.stringify({mode:'compact',preserveMe:7}));
const original={copy:TuiAltScreen.prototype.getActiveSelectionText,write:ProcessTerminal.prototype.write,
 overlays:TuiAltScreen.prototype.compositeOverlays,flashes:TuiAltScreen.prototype.compositeFlashes};
const jiti=createJiti(import.meta.url),extension=await jiti.import(join(process.cwd(),'extensions/index.ts'),{default:true});
const {frameNativeRows}=await jiti.import(join(process.cwd(),'extensions/full-frame.ts'));
const {removeSelectionMetadata}=await jiti.import(join(process.cwd(),'extensions/selection-ranges.ts'));
const theme={fg:(_role,s)=>s,bg:(_role,s)=>s,bold:s=>s};
let events,commands,reloads=0;const notices=[];
const stop=async()=>{for(const fn of [...events.get('session_shutdown')??[]])await fn()};
function boot(){events=new Map();commands=new Map();extension({on(n,f){const a=events.get(n)??[];a.push(f);events.set(n,a)},
 registerCommand(n,c){commands.set(n,c)},registerToolRenderer(){},getAllTools(){return []},registerEntryRenderer(){},appendEntry(){}})}
const ctx={hasUI:true,ui:{notify(message,type){notices.push({message,type})}},async reload(){reloads++;await stop();boot()}};
const config=()=>JSON.parse(readFileSync(path,'utf8'));
const rows=()=>frameNativeRows('Test',['literal │ text'],40,theme).lines;
const native=()=>{
 assert.equal(TuiAltScreen.prototype.getActiveSelectionText,original.copy);
 assert.equal(ProcessTerminal.prototype.write,original.write);
 assert.equal(TuiAltScreen.prototype.compositeOverlays,original.overlays);
 assert.equal(TuiAltScreen.prototype.compositeFlashes,original.flashes);
 assert.ok(rows().every(line=>removeSelectionMetadata(line)===line),'off renders no private metadata');
};
const enabled=()=>{assert.notEqual(TuiAltScreen.prototype.getActiveSelectionText,original.copy);assert.ok(rows().some(line=>removeSelectionMetadata(line)!==line))};
try{
 boot();native();
 await commands.get('pretty-tui').handler('status',ctx);assert.ok(notices.at(-1).message.includes('selection copy: off'));
 assert.deepEqual(commands.get('pretty-tui').getArgumentCompletions('selection-copy').map(x=>x.value),['selection-copy on','selection-copy off']);
 await commands.get('pretty-tui').handler('selection-copy on',ctx);
 enabled();assert.equal(config().selectionCopy,true);assert.equal(config().mode,'compact');assert.equal(config().preserveMe,7);assert.equal(reloads,1);
 await commands.get('pretty-tui').handler('status',ctx);assert.ok(notices.at(-1).message.includes('selection copy: on'));
 await commands.get('pretty-tui').handler('selection-copy off',ctx);
 native();assert.equal(config().selectionCopy,false);assert.equal(reloads,2);
 const menuCtx={...ctx,ui:{...ctx.ui,async select(title,items){return items.find(item=>item.startsWith(title==='Copy settings'?'Selection copy':'Copy settings'))}}};
 await commands.get('pretty-tui').handler('',menuCtx);enabled();assert.equal(config().selectionCopy,true);
 await commands.get('pretty-tui').handler('',menuCtx);native();assert.equal(config().selectionCopy,false);
 for(let i=0;i<5;i++){
  await commands.get('pretty-tui').handler('selection-copy on',ctx);enabled();
  await commands.get('pretty-tui').handler('selection-copy off',ctx);native();
 }
 await commands.get('pretty-tui').handler('selection-copy on',{...ctx,async reload(){throw Error('fixture reload failure')}});
 assert.equal(config().selectionCopy,true);assert.equal(notices.at(-1).type,'warning');native();
 await stop();boot();enabled();
 await commands.get('pretty-tui').handler('disable',ctx);native();assert.equal(config().enabled,false);
 const disabledSettings=config(),disabledReloads=reloads;
 await commands.get('pretty-tui').handler('selection-copy off',ctx);native();
 assert.deepEqual(config(),disabledSettings);assert.equal(reloads,disabledReloads);
 await commands.get('pretty-tui').handler('enable',ctx);enabled();
 assert.deepEqual(config(),{...disabledSettings,enabled:true});
 assert.ok(commands.get('pretty-tui').getArgumentCompletions('compact'));
 await stop();writeFileSync(path,JSON.stringify({selectionCopy:'true'}));boot();native();
 const count=reloads;await commands.get('pretty-tui').handler('selection-copy maybe',ctx);
 assert.equal(notices.at(-1).type,'error');assert.equal(reloads,count);
 console.log('Selection option passed: default off, persistent on/off, menu, completions, native restoration, repeated toggles, reload failure, disabled extension and malformed config.');

 // All copy commands share persistence/reload behavior but change only their own setting.
 await stop();writeFileSync(path,JSON.stringify({mode:'full',selectionCopy:true,preserveMe:7}));boot();
 await commands.get('pretty-tui').handler('status',ctx);
 assert.match(notices.at(-1).message,/message copy: on · code block copy: on · selection copy: on/);
 await commands.get('pretty-tui').handler('',{...ctx,hasUI:false});
 assert.match(notices.at(-1).message,/message copy: on · code block copy: on/);
 for(const [command,key,title] of [['message-copy','messageCopy','Message copy'],['code-block-copy','codeBlockCopy','Code block copy']]){
  assert.deepEqual(commands.get('pretty-tui').getArgumentCompletions(command).map(x=>x.value),[`${command} on`,`${command} off`]);
  for(const value of [false,true,false]){
   const before=config(),count=reloads;
   await commands.get('pretty-tui').handler(`${command} ${value?'on':'off'}`,ctx);
   assert.deepEqual(config(),{...before,[key]:value});assert.equal(reloads,count+1);enabled();
   await commands.get('pretty-tui').handler('status',ctx);
   assert.ok(notices.at(-1).message.includes(`${title.toLowerCase()}: ${value?'on':'off'}`));
  }
  const menuCtx={...ctx,ui:{...ctx.ui,async select(menuTitle,items){return items.find(item=>item.startsWith(menuTitle==='Copy settings'?title:'Copy settings'))}}};
  for(const value of [true,false]){
   const before=config(),count=reloads;
   await commands.get('pretty-tui').handler('',menuCtx);
   assert.deepEqual(config(),{...before,[key]:value});assert.equal(reloads,count+1);enabled();
  }
  const before=config(),count=reloads;
  await commands.get('pretty-tui').handler(`${command} maybe`,ctx);
  assert.equal(notices.at(-1).type,'error');assert.ok(notices.at(-1).message.includes(`${command} on`));
  assert.deepEqual(config(),before);assert.equal(reloads,count);
  await commands.get('pretty-tui').handler(`${command} on`,{...ctx,async reload(){throw Error('fixture reload failure')}});
  assert.equal(config()[key],true);assert.equal(notices.at(-1).type,'warning');
  await stop();boot();
  await commands.get('pretty-tui').handler('disable',ctx);native();
  const disabled=config(),disabledCount=reloads;
  await commands.get('pretty-tui').handler(`${command} off`,ctx);native();
  assert.deepEqual(config(),disabled);assert.equal(reloads,disabledCount);
  assert.match(notices.at(-1).message,/\/pretty-tui enable/);
  await commands.get('pretty-tui').handler('enable',ctx);enabled();
 }
 await stop();writeFileSync(path,JSON.stringify({messageCopy:'false',codeBlockCopy:0}));boot();
 await commands.get('pretty-tui').handler('status',ctx);
 assert.match(notices.at(-1).message,/message copy: on · code block copy: on · selection copy: off/);
 // Background is configurable in clean, but only paints compact and full cards.
 assert.match(notices.at(-1).message,/card background: on/);
 assert.deepEqual(commands.get('pretty-tui').getArgumentCompletions('back').map(x=>x.value),['background on','background off']);
 const initial=config(),initialReloads=reloads;
 await commands.get('pretty-tui').handler('',{...ctx,ui:{...ctx.ui,async select(title,items){
  const item=items.find(item=>item.startsWith('Card background'));
  assert.match(item,/on · compact and full modes/);
  return item;
 }}});
 assert.deepEqual(config(),{...initial,cardBackground:false});assert.equal(reloads,initialReloads+1);
 await commands.get('pretty-tui').handler('status',ctx);
 assert.match(notices.at(-1).message,/mode: clean · card background: off/);
 await commands.get('pretty-tui').handler('background on',ctx);
 assert.deepEqual(config(),{...initial,cardBackground:true});assert.equal(reloads,initialReloads+2);
 // Navigation alone never saves settings or reloads the host.
 const navigationBefore=config(),navigationReloads=reloads;
 const choices=['Copy settings','Back','Copy settings',undefined];
 const seen=[];
 await commands.get('pretty-tui').handler('',{...ctx,ui:{...ctx.ui,async select(title,items){
  seen.push(title);
  if(title==='pi-pretty-tui settings'){
   assert.ok(!items.some(item=>/^(Message copy|Code block copy|Selection copy)/.test(item)));
   assert.equal(items.length,6);
  }else{
   assert.equal(title,'Copy settings');assert.equal(items.length,4);assert.ok(items.includes('Back'));
  }
  const choice=choices.shift();return choice===undefined?undefined:items.find(item=>item.startsWith(choice));
 }}});
 assert.deepEqual(seen,['pi-pretty-tui settings','Copy settings','pi-pretty-tui settings','Copy settings']);
 assert.deepEqual(config(),navigationBefore);assert.equal(reloads,navigationReloads);
 // Another window saves after this instance has loaded its own settings.
 for (const [command, patch] of [
  ['selection-copy on', {selectionCopy:true}], ['message-copy off', {messageCopy:false}],
  ['background off', {cardBackground:false}], ['code-block-copy off', {codeBlockCopy:false}], ['compact', {mode:'compact'}],
  ['disable', {enabled:false}], ['enable', {enabled:true}],
 ]) {
  await stop();
  writeFileSync(path, JSON.stringify({mode:'clean', removedByOtherWindow:true}));
  boot();
  const latest = {mode:'full', enabled:command !== 'enable', markdownEmphasis:'native', custom:{keep:42}};
  writeFileSync(path, JSON.stringify(latest));
  await commands.get('pretty-tui').handler(command, ctx);
  assert.deepEqual(config(), {...latest, ...patch}, command + " overwrote another window's settings");
 }
 await stop();
 rmSync(path);
 boot();
 const noReload = {...ctx, async reload(){}};
 const save = commands.get('pretty-tui').handler;
 await Promise.all(['full','message-copy off','selection-copy on'].map(command => save(command, noReload)));
 assert.deepEqual(config(), {mode:'full', messageCopy:false, selectionCopy:true});
 const broken = '{"mode":"clean",';
 writeFileSync(path, broken);
 await save('selection-copy off', ctx);
 assert.equal(notices.at(-1).type, 'error');
 assert.equal(readFileSync(path, 'utf8'), broken);
 console.log('Cross-window settings preserved for mode, enable/disable and all copy options.');
 console.log('Copy options passed: default on, independent persistence, commands, menu, completions, reload failure, disabled extension and malformed config.');
}finally{await stop();native();rmSync(dir,{recursive:true,force:true})}
