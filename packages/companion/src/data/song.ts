export function songName(path:string) {
  const name=(path.split('/').pop()??'').replace(/\.[cm]?[jt]sx?$/i,'').replace(/\.project$/i,'')
    .replace(/[_.-]+/g,' ').trim();
  return name && !/^(audiocode|project|index|main)$/i.test(name)
    ? name.replace(/\b[a-z]/g,letter=>letter.toUpperCase()) : 'Untitled song';
}
