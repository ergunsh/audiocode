import {lstat, mkdir, mkdtemp, readdir, realpath, rm} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';

// Only the creator can schedule cleanup. Never accept a project, previous run
// or report as a deletion target. Keep exports, measurements and logs in place.
async function ownedDirectory(prefix) {
  await mkdir(dirname(prefix), {recursive: true});
  const path = await mkdtemp(join(await realpath(dirname(prefix)), basename(prefix)));
  const owner = await lstat(path, {bigint: true});
  async function checkOwner() {
    const current = await lstat(path, {bigint: true});
    if (!current.isDirectory() || owner.dev !== current.dev || owner.ino !== current.ino) {
      throw new Error(`Verification workspace was replaced: ${path}`);
    }
  }
  return {path, checkOwner};
}

// Use only for scratch that has no consumers after the invocation. Check
// identity again on disposal, even on an exception or an interrupted job.
export async function scratchDirectory(prefix) {
  const {path, checkOwner} = await ownedDirectory(prefix);
  return {
    path,
    async [Symbol.asyncDispose]() {
      await checkOwner();
      await rm(path, {recursive: true, maxRetries: 3});
    },
  };
}

// Corpus reports and references are written beside the disposable project.
export async function corpusCopy(directory) {
  const {path, checkOwner} = await ownedDirectory(join(directory, 'corpus-'));
  return {
    path,
    async remove() {
      await checkOwner();
      await rm(path, {recursive: true});
    },
  };
}

export async function verificationWorkspace(prefix) {
  const {path, checkOwner} = await ownedDirectory(prefix);
  return {
    path,
    async [Symbol.asyncDispose]() {
      await checkOwner();
      // Music checks use either one project or one per rate, scenario or
      // processor family. Never traverse a link, including a borrowed reference.
      const projects = [path];
      for (const child of await readdir(path, {withFileTypes: true})) {
        if (child.isDirectory() && !child.name.startsWith('.')) projects.push(join(path, child.name));
      }
      for (const project of projects) {
        await removeCache(join(project, '.audio', 'cache'));
        await removeCache(join(project, 'node_modules'));
      }
      for (const file of await readdir(path, {withFileTypes: true})) {
        if (file.isFile() && /^audiocode-\d+\.\d+\.\d+[-.\w]*\.tgz$/.test(file.name)) await rm(join(path, file.name));
      }
      await removeCache(join(path, 'npm-cache', '_cacache'));
    },
  };
}

async function removeCache(path) {
  try {
    if (await realpath(path) === path) await rm(path, {recursive: true, force: true});
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
