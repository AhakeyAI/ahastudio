import { descendants, runs, readOffice, relationships } from './ooxml-reader.js';
export async function parsePptx(bytes: Buffer) {
  const read = await readOffice(bytes);
  const rels = relationships(read, 'ppt/_rels/presentation.xml.rels');
  const used = new Set<string>();
  const slides = descendants(read('ppt/presentation.xml', 'presentation'), 'sldId').map(({ attrs }) => {
    const key = rels.get(attrs['r:id'])?.replace(/^\/ppt\//, '');
    if (!key || !/^slides\/[^/]+\.xml$/.test(key) || used.has(key)) throw Error('幻灯片引用无效');
    used.add(key);
    return descendants(read('ppt/' + key, 'sld'), 'p')
      .map(runs)
      .join('\n');
  });
  return { slides };
}
