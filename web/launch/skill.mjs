import pkg from '../../package.json' with { type: 'json' };

// Bound registry retries before the CLI can apply its own install settings.
export const initCommand = `npx --yes --fetch-retries=0 --fetch-timeout=15000 ${pkg.name}@latest init "$slug" --json`;

// Keep the agent's folder choice in the private, offline rehearsal.
export function localSkill(skill, archive) {
  const file = "'" + archive.replaceAll("'", "'\\''") + "'";
  const trial = skill.replace(initCommand,
    () => `npx --yes --offline --package=${file} audiocode init "$slug" --package ${file} --offline --json`);
  if (trial === skill) throw Error('Missing AudioCode init command in the built launch skill.');
  return trial;
}
