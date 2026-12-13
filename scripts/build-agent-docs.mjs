import assert from 'node:assert/strict';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import ts from 'typescript';
import { semanticHash } from '../dist/canonical.js';
import { agentBuildIdentity } from '../dist/agent-docs.js';
const root = resolve('.'), output = resolve('dist/agent-docs');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await cp('consumer', output, { recursive: true });
// Ship only reviewed source files. A local render or Canvas receipt in the
// example directory must never become part of a package.
for (const [recipe,effect] of [['glasshouse','glass'],['double-take','oxide']]) {
  const folder = resolve(output, 'recipes',recipe);
  await mkdir(folder, {recursive:true});
  for (const name of ['song.ts',recipe==='glasshouse'?'panel.ts':'reels.ts',effect+'.rs',effect+'.dsp.ts']) {
    await cp(resolve('examples',recipe,name),resolve(folder,name));
  }
}
const voiceCapabilities = JSON.parse(await readFile('packages/sdk/src/voice-capabilities.json', 'utf8'));
const synthesisPath = resolve(output, 'topics/synthesis.md');
await writeFile(synthesisPath, (await readFile(synthesisPath, 'utf8')) + '\n## Native voice graph node admission\n\n' +
  'The SDK and native compiler consume this same versioned capability manifest. General acyclic voice graphs admit: ' +
  Object.keys(voiceCapabilities.nodes).join(', ') + '.\n' +
  'SVF supports lowpass, highpass, bandpass and notch; pan and independent branches retain stereo state. ' +
  'Saturation and sample-player templates retain their separately admitted specialized shapes. ' +
  'Delay/convolution/effect buses are not nodes in this voice graph subset.\n');
const families = JSON.parse(await readFile('consumer/families.json', 'utf8'));
const program = ts.createProgram(['dist/index.d.ts'], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext });
const checker = program.getTypeChecker();
const source = program.getSourceFile(resolve('dist/index.d.ts')) ?? program.getSourceFile('dist/index.d.ts');
const symbols = checker.getExportsOfModule(checker.getSymbolAtLocation(source)).map(alias => {
  const symbol = alias.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(alias) : alias;
  const declarations = symbol.getDeclarations() ?? [];
  assert(declarations.length, `no declaration for ${alias.name}`);
  const module = basename(declarations[0].getSourceFile().fileName, '.d.ts');
  const family = families.find(f => f.modules.includes(module));
  assert(family, `unclassified exported symbol ${alias.name} from ${module}`);
  return { name: alias.name, family: family.id, declaration: `${module}.d.ts`, signature: declarations.map(d => d.getText()).join('\n') };
}).sort((a,b) => a.name.localeCompare(b.name));
const contract = JSON.parse(await readFile('consumer/contract.json','utf8'));
assert.equal(semanticHash(symbols), contract.exportDeclarations, 'export/options drift: review consumer docs and execution coverage before updating consumer/contract.json');
const packageVersion = JSON.parse(await readFile('package.json', 'utf8')).version;
const buildIdentity = await agentBuildIdentity(resolve('dist'));
const index = { schemaVersion: 1, packageVersion, buildIdentity, families: families.map(({modules,...f}) => ({...f, symbols:symbols.filter(s=>s.family===f.id).map(s=>s.name)})) };
const indexText = JSON.stringify(index);
assert(indexText.length <= 12000, `compact index exceeds frozen budget: ${indexText.length}`);
await writeFile(resolve(output,'index.json'),indexText+'\n');
await writeFile(resolve(output,'symbols.json'),JSON.stringify(symbols)+'\n');
const files = {};
for (const name of (await readdir(output,{recursive:true})).sort()) {
  if (!/\.(md|json|ts|mjs|rs)$/.test(name)) continue;
  files[name] = semanticHash(await readFile(resolve(output,name),'utf8'));
}
await writeFile(resolve(output,'manifest.json'), JSON.stringify({schemaVersion:1, packageVersion, buildIdentity, docIdentity:semanticHash(files), files},null,2)+'\n');
console.log(JSON.stringify({ok:true, symbols:symbols.length,indexCharacters:indexText.length,buildIdentity}));
