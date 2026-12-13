import * as sdk from './sdk';
import { initialize, render } from './platform';
import { compileProjectIr } from '../../packages/sdk/src/ir';
import { compilerProvenance } from '../../packages/sdk/src/compiler-provenance';
import { projectParts } from '../../packages/sdk/src/dev/parts';
import type { AudioProject } from '../../packages/sdk/src/project';
import type TS from 'typescript';

// The build prepends the same TypeScript compiler shipped by the local package.
declare const ts: typeof TS;
const { AudioCodeError } = sdk;

function evaluate(source: string): AudioProject {
  if (new TextEncoder().encode(source).length > 128 * 1024)
    throw new AudioCodeError('RESOURCE_LIMIT', 'Use a single score up to 128 KiB');
  const result = ts.transpileModule(source, {
    fileName: 'audiocode.project.ts',
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    transformers: { before: [context => file => {
      const visit: TS.Visitor = node => {
        if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
          return context.factory.createObjectLiteralExpression([
            context.factory.createPropertyAssignment('url', context.factory.createStringLiteral('file:///audiocode.project.ts')),
          ]);
        }
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
          throw new AudioCodeError('UNSUPPORTED_WEB_IMPORT', 'Dynamic imports require the local package');
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text !== 'audiocode')
          throw new AudioCodeError('UNSUPPORTED_WEB_IMPORT', 'Only imports from "audiocode" are supported here');
        return ts.visitEachChild(node, visit, context);
      };
      return ts.visitEachChild(file, visit, context);
    }] },
  });
  const first = result.diagnostics?.find(d => d.category === ts.DiagnosticCategory.Error);
  if (first) {
    const at = first.file?.getLineAndCharacterOfPosition(first.start ?? 0);
    throw new AudioCodeError('TYPESCRIPT_ERROR', (at ? 'Line ' + (at.line + 1) + ' · ' : '') +
      ts.flattenDiagnosticMessageText(first.messageText, '\n'));
  }
  const modules = new Proxy(sdk, {
    get(target, name, receiver) {
      if (typeof name === 'string' && !Object.hasOwn(target, name))
        throw new AudioCodeError('UNSUPPORTED_WEB_API', name + ' is unavailable in AudioCode Web. Try the local package.');
      return Reflect.get(target, name, receiver);
    },
  });
  const exports: { default?: AudioProject } = {};
  // This executes only in a disposable worker inside an opaque sandbox.
  new Function('exports', 'require', result.outputText)(exports, (name: string) => {
    if (name !== 'audiocode') throw new AudioCodeError('UNSUPPORTED_WEB_IMPORT', 'Only audiocode is available');
    return modules;
  });
  if (exports.default?.kind !== 'audio-project-v0.1')
    throw new AudioCodeError('INVALID_PROJECT', 'Export a standalone() or project() score as default');
  return exports.default;
}

async function compile(source: string, wasm: ArrayBuffer) {
  await initialize(wasm);
  const artifact = compileProjectIr(evaluate(source));
  const rendered = render(artifact.canonicalJson, artifact.projectHash);
  const provenance = compilerProvenance(artifact);
  if (!provenance) throw new AudioCodeError('INVALID_IR', 'Missing score identities');
  return { ...rendered, parts: projectParts(artifact.ir, provenance) };
}

export type WebRender = Awaited<ReturnType<typeof compile>>;
self.onmessage = async ({ data: { source, wasm }, ports }) => {
  // A private port separates completed renders from arbitrary score messages.
  const port = ports[0]!;
  try {
    const result = await compile(source, wasm);
    const stereo = [result.master, ...Object.values(result.tracks)];
    if (result.signal) stereo.push(result.signal);
    port.postMessage({ result }, [result.wav.buffer, ...stereo.flat().map(samples => samples.buffer)]);
  } catch (error) {
    port.postMessage({ error: {
      code: error instanceof AudioCodeError ? error.code : error instanceof WebAssembly.RuntimeError ? 'WEB_RENDER_FAILED' : 'SCORE_ERROR',
      message: error instanceof Error ? error.message : String(error),
    } });
  }
};
