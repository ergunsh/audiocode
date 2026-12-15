import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {read, save} from './fixtures.mjs';
import {prompt} from './scenarios.mjs';

// Explicit opt-in path for unattended runs. Never invoked by prepare, probe or score.
export function execute(dir,run) {
  const bin = process.env.CODEX_BIN || 'codex';
  const version = execFileSync(bin,['--version'],{encoding:'utf8'}).trim();
  if (run.runner || run.trials.some(t=>existsSync(join(t.cwd,'RESPONSE.md'))))
    throw new Error('Use fresh workspaces. This run has already started.');
  run.runner = version;
  save(join(dir,'run.json'),run);
  for (const trial of run.trials) {
    const {cwd,id,key} = trial;
    const folder = join(dir,key);
    const input = read(join(folder,'prompt.txt'));
    if (input!==prompt(id,cwd)+'\n') throw new Error('Prompt drift for '+key);
    const started = Date.now();
    const result = spawnSync(bin,['exec','--ephemeral','--ignore-user-config','--skip-git-repo-check',
      '--sandbox','workspace-write','--model',run.model,'-c','model_reasoning_effort="'+run.effort+'"',
      '--output-last-message',join(folder,'reply.md'),'-'],
      {cwd, input, encoding:'utf8',timeout:600000,maxBuffer:16*1024*1024,
        env:{...process.env,npm_config_offline:'true',AUDIOCODE_ENGINE:''}});
    // Keep listener text and status, not raw tool traces or local capability URLs.
    const receipt = {status:result.status, signal:result.signal, error:result.error?.code,
      elapsedMs:Date.now()-started};
    save(join(folder,'execution.json'),receipt);
    console.log(key,receipt);
    if (result.status!==0) {
      process.exitCode = 1;
      console.error('Agent process did not complete. Remaining trials left unstarted.');
      break;
    }
  }
}
