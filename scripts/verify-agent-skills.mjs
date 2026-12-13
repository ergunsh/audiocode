import { scratchDirectory } from '../verification/support/workspace.mjs';
import { tmpdir } from "node:os";
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,readFile,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
const input=JSON.parse(await readFile(resolve('.audio/verification/agent-experience/init.json')));assert(input.pass);
await using sandbox=await scratchDirectory(join(tmpdir(),'audiocode-skill-acceptance-'));
const root=sandbox.path,cli=join(input.project,'node_modules/audiocode/dist/cli.js'),run=promisify(execFile);
const report={suite:'agent-skills',pass:false,root,cases:[],companionFinalGate:'deterministic lifecycle only; fresh-agent and Codex in-app evidence is recorded separately'};
const env={...process.env,npm_config_cache:join(root,'cache')};delete env.AUDIOCODE_ENGINE;
async function call(args,expected=0,cwd=root,selectedCli=cli){let result;try{result=await run(process.execPath,[selectedCli,...args],{cwd,env,timeout:180000,maxBuffer:16*1024*1024});assert.equal(expected,0);}catch(error){if(expected===0||error.code!==expected)throw error;result=error;}return JSON.parse(result.stdout);}
const mark=name=>report.cases.push(name),hash=bytes=>createHash('sha256').update(bytes).digest('hex');
try{
 const info=await call(['skill','--json']),docs=await call(['docs','--json']);assert.equal(info.state,'packaged');assert.equal(info.buildIdentity,docs.buildIdentity);assert.equal(info.docIdentity,docs.docIdentity);await readFile(info.entry);
 const source=await readFile(info.entry,'utf8');assert(source.length<6000);
 const bootstrapSkill=await readFile(resolve('skills/audiocode/SKILL.md'),'utf8');
 for(const skillText of [bootstrapSkill,source]){
  assert.match(skillText.replace(/\s+/g,' '),/original 2–4 bar sketch.*before private auditions/i);
  assert.match(skillText.replace(/\s+/g,' '),/audiocode progress "[^"]+".*export const takeNote.*audiocode progress --done/);
  assert.match(skillText.replace(/\s+/g,' '),/firstPreview.*npm run check.*npm run build.*Play.*loop.*without waiting.*audition/i);
  assert.match(skillText.replace(/\s+/g,' '),/Play.*without waiting.*docs sound-design --json.*design .*Audition .*loop before .*arrangement/);
 }
 mark('bootstrap-and-installed-skills-open-original-sketch-before-private-audition');
 assert.match(source.replace(/\s+/g,' '),/working title.*unused kebab-case.*songTitle.*same folder through revisions/);
 assert.match(source,/docs foundations --json[\s\S]*auditionCanvas[\s\S]*Save variation[\s\S]*canvas <file> --json/);
 assert.match(source.replace(/\s+/g,' '),/one musical question.*two or three.*combine them.*knobs.*waveform.*envelope.*Retire unrelated controls/);
 for(const match of source.matchAll(/\[[^\]]*\]\(([^)#]+)(?:#[^)]*)?\)/g))await readFile(resolve(info.sourceDirectory,match[1]));
 mark('packaged-discovery-identity-and-contained-reference-links');
 const parent=join(root,'.agents/skills');await mkdir(parent,{recursive:true});await writeFile(join(root,'AGENTS.md'),'Custom project instructions.\n');await writeFile(join(parent,'unrelated-config.json'),'{}\n');
 const destination=join(parent,'audiocode');const installed=await call(['skill','install',destination,'--json']);assert.equal(installed.action,'installed');assert.equal(installed.globalConfigurationChanged,false);
 assert.equal((await call(['skill','install',destination])).action,'unchanged');assert.equal((await call(['skill','check',destination])).action,'checked');
 const recordPath=join(destination,'skill-install.json'),originalRecord=await readFile(recordPath),record=JSON.parse(originalRecord);assert.equal(record.cliPath,cli);
 assert.equal(await readFile(join(root,'AGENTS.md'),'utf8'),'Custom project instructions.\n');assert.equal(await readFile(join(parent,'unrelated-config.json'),'utf8'),'{}\n');
 mark('explicit-project-local-install-check-idempotence-and-unrelated-content-preservation');
 const skill=join(destination,'SKILL.md'),originalSkill=await readFile(skill);await writeFile(skill,originalSkill+'\nCustom authored instruction.\n');
 for(const action of ['install','check','remove'])assert.equal((await call(['skill',action,destination],1)).error.code,'SKILL_CONFLICT');
 assert.match(await readFile(skill,'utf8'),/Custom authored instruction/);await writeFile(skill,originalSkill);
 await writeFile(join(destination,'keep.txt'),'User content.');assert.equal((await call(['skill','remove',destination],1)).error.code,'SKILL_CONFLICT');assert.equal(await readFile(join(destination,'keep.txt'),'utf8'),'User content.');await rm(join(destination,'keep.txt'));
 await writeFile(recordPath,JSON.stringify({...record,buildIdentity:'sha256:controlled-stale-copy'}));assert.equal((await call(['skill','check',destination],1)).error.code,'SKILL_MISMATCH');await writeFile(recordPath,originalRecord);
 await writeFile(recordPath,'null');assert.equal((await call(['skill','check',destination],1)).error.code,'SKILL_INVALID');await writeFile(recordPath,originalRecord);
 const unrelated=join(root,'unrelated');await mkdir(unrelated);await writeFile(join(unrelated,'SKILL.md'),'User-owned skill');assert.equal((await call(['skill','install',unrelated],1)).error.code,'SKILL_COLLISION');assert.equal(await readFile(join(unrelated,'SKILL.md'),'utf8'),'User-owned skill');
 const linked=join(root,'link');await symlink(destination,linked);assert.equal((await call(['skill','install',linked],1)).error.code,'SKILL_PATH');
 mark('customization-extra-files-stale-invalid-record-collision-and-symlink-refusals');
 await writeFile(recordPath,JSON.stringify({...record,state:'installing'}));await rm(join(destination,'references/codex.md'));
 assert.equal((await call(['skill','check',destination],1)).error.code,'SKILL_CONFLICT');assert.equal((await call(['skill','install',destination])).action,'installed');assert.equal((await call(['skill','check',destination])).action,'checked');mark('interrupted-install-resumes-only-missing-owned-files');
 const bootstrap=await call(['init',join(root,'skill-created'),'--offline','--package',join(input.project,'.audiocode/audiocode.tgz'),'--json'],0,root,record.cliPath);assert.equal(bootstrap.state,'ready');
 const manual=await call(['init',join(root,'manual-created'),'--offline','--package',join(input.project,'.audiocode/audiocode.tgz'),'--json']);assert.equal(manual.state,'ready');
 assert.equal(await readFile(join(bootstrap.projectRoot,'audiocode.project.ts'),'utf8'),await readFile(join(manual.projectRoot,'audiocode.project.ts'),'utf8'));
 const audio=[];
 for(const project of [bootstrap.projectRoot,manual.projectRoot]){
  const projectCli=join(project,'node_modules/audiocode/dist/cli.js');assert.equal((await call(['skill','check',destination],0,project,projectCli)).action,'checked');
  const result=await call(['render','master','audiocode.project.ts','--intent','export','--quality','final','--encoding','wav-pcm24'],0,project,projectCli);assert.equal(typeof result.path,'string');assert.equal((await readFile(result.path)).toString('ascii',0,4),'RIFF');audio.push(result);
 }
 for(const field of ['renderHash','nativePcmHash','encodedFileHash'])assert.equal(audio[0][field],audio[1][field]);
 report.bootstrapProject=bootstrap.projectRoot;report.manualProject=manual.projectRoot;report.skillDirectory=destination;report.cli=record.cliPath;report.identities={build:docs.buildIdentity,docs:docs.docIdentity};
 const projectFiles=['audiocode.project.ts','AGENTS.md','package.json','package-lock.json'];const before=Object.fromEntries(await Promise.all(projectFiles.map(async name=>[name,hash(await readFile(join(bootstrap.projectRoot,name)))])));
 const local=join(bootstrap.projectRoot,'.agents/skills/audiocode');await call(['skill','install',local]);assert.equal((await call(['skill','remove',local])).action,'removed');
 for(const name of projectFiles)assert.equal(hash(await readFile(join(bootstrap.projectRoot,name))),before[name]);
 mark('shared-init-bootstrap-and-manual-native-audio-parity-with-project-file-preservation');
 // Independent lifecycle target leaves the main installed copy for behavioral evaluation.
 const removal=join(parent,'removal-case');await call(['skill','install',removal]);const removalRecord=JSON.parse(await readFile(join(removal,'skill-install.json')));removalRecord.state='removing';await writeFile(join(removal,'skill-install.json'),JSON.stringify(removalRecord));await rm(join(removal,'SKILL.md'));
 assert.equal((await call(['skill','remove',removal])).action,'removed');assert.equal(await stat(removal).catch(()=>null),null);assert.equal(await readFile(join(parent,'unrelated-config.json'),'utf8'),'{}\n');
 mark('interrupted-removal-retries-without-parent-or-host-configuration-writes');
 report.pass=true;
}catch(error){report.error={message:error.message,stack:error.stack,stdout:error.stdout,stderr:error.stderr};process.exitCode=1;}
const output=resolve('.audio/verification/agent-experience/skills.json'),text=JSON.stringify(report,null,2)+'\n';await writeFile(output,text);await writeFile(output.replace('.json',`-${Date.now()}.json`),text);console.log(text);
