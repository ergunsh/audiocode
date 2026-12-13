// WAV references use AudioCode directly. MP3 and FLAC need only a local
// decoder. Hand the selected frames to the same native measurement path.
import { execFile } from 'node:child_process';
import { stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { arrange, audioClip, bpm, bus, master, project, registry, render, sample, sec } from 'audiocode';

const rate = 48000;
const short = 'Reference ends before the passage. Choose an earlier offset or fewer bars.';

/**
 * Only decode the requested excerpt. Preserve floating peaks above 0 dBFS.
 * @param {string} path @param {string} format @param {number} offset
 * @param {number} frames @param {string} root
 */
async function decode(path, format, offset, frames, root) {
  const size = frames * 8;
  if (size > 128 * 1024 * 1024) throw new Error('Choose a shorter reference excerpt (up to 128 MiB of stereo PCM).');
  let pcm;
  try {
    ({ stdout: pcm } = await promisify(execFile)('ffmpeg', [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', format,
      '-ss', String(offset), '-i', path, '-map', '0:a:0', '-vn',
      '-af', 'aresample=48000,atrim=end_sample=' + frames, '-ac', '2', '-f', 'f32le', 'pipe:1',
    ], { encoding: 'buffer', maxBuffer: size + 65536, timeout: 60000 }));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error('MP3 and FLAC references need ffmpeg on PATH. You can also use a local WAV.');
    }
    throw new Error('Could not decode the local ' + format + ' reference. Try a WAV or another offset.');
  }
  if (pcm.length !== size) throw new Error(short);

  // The registry accepts ordinary IEEE float WAV. A pipe has no RIFF lengths.
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(size + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 8, 28);
  header.writeUInt16LE(8, 32);
  header.writeUInt16LE(32, 34);
  header.write('data', 36);
  header.writeUInt32LE(size, 40);
  const wav = join(root, 'excerpt.wav');
  await writeFile(wav, [header, pcm], { flag: 'wx' });
  return wav;
}

/** @param {string} file @param {number} offset @param {number} frames @param {string} root */
export async function reference(file, offset, frames, root) {
  const path = resolve(file);
  const format = extname(path).slice(1).toLowerCase();
  if (!['wav', 'mp3', 'flac'].includes(format) || !(await stat(path)).isFile()) {
    throw new Error('Choose a local WAV, MP3 or FLAC file.');
  }
  const wav = format === 'wav' ? path : await decode(path, format, offset, frames, root);
  const asset = await registry(root).import(wav, { as: 'source' });
  const start = format === 'wav' ? Math.round(offset * rate) : 0;
  if (Math.round(asset.frames * rate / asset.sampleRate) < start + frames) throw new Error(short);
  const song = arrange(audioClip(sample('source'))).id('reference');
  const score = project({ tempo: bpm(60), arrangement: song, executionContext: { projectRoot: root },
    master: master({ input: bus({ id: 'excerpt', input: song }) }) });
  return render(score, 'master', { sampleRate: rate, intent: 'export', tail: 'truncate',
    range: sec(start / rate, (start + frames) / rate) });
}
