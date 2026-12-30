import { posix } from 'node:path';
import { descendants, runs, readOffice, relationships, type Part } from './ooxml-reader.js';
import { alternative, pictureFrame, pngReader, slideText, type Alpha } from './pptx-compat.js';
import { coordinate, frame, geometry, identity } from './pptx-geometry.js';

const child = (p: Part | undefined, name: string) => p?.children.find((n) => n.name === name);
const first = (p: Part | undefined, name: string) => p && descendants(p, name)[0];
export async function parsePptx(bytes: Buffer, masks = new Map<string, Alpha>()) {
  const validPng = pngReader(masks);
  const read = await readOffice(bytes);
  const rels = relationships(read, 'ppt/_rels/presentation.xml.rels');
  const presentation = read('ppt/presentation.xml', 'presentation');
  const size = first(presentation, 'sldSz')?.attrs;
  const width = Math.max(1, coordinate(size?.cx) || 12192000),
    height = Math.max(1, coordinate(size?.cy) || 6858000);
  const used = new Set<string>();
  const images: Record<string, string> = {};
  const related = (file: string, kind: string, id?: string, paired = false) => {
    const list = read.parts.get(posix.join(posix.dirname(file), '_rels', posix.basename(file) + '.rels'));
    if (paired && id && list) {
      const matches = list.children.filter(r => r.name === 'Relationship' && r.attrs.Id === id);
      const attrs = matches[0]?.attrs;
      if (matches.length !== 1 || !attrs.Type?.endsWith('/' + kind) ||
          (attrs.TargetMode && attrs.TargetMode !== 'Internal') || !attrs.Target || /^(?:[a-z]+:|\/\/)/i.test(attrs.Target)) return '';
      return posix.normalize(attrs.Target.startsWith('/') ? attrs.Target.slice(1) : posix.join(posix.dirname(file), attrs.Target));
    }
    const rel =
      list &&
      descendants(list, 'Relationship').find(
        (r) => r.attrs.TargetMode !== 'External' && (id ? r.attrs.Id === id : r.attrs.Type?.endsWith('/' + kind)),
      );
    const path = rel?.attrs.Target;
    return path ? posix.resolve('/', posix.dirname(file), path).slice(1) : '';
  };
  const pages = descendants(presentation, 'sldId').map(({ attrs }) => {
    const key = rels.get(attrs['r:id'])?.replace(/^\/ppt\//, '');
    if (!key || !/^slides\/[^/]+\.xml$/.test(key) || used.has(key)) throw Error('幻灯片引用无效');
    used.add(key);
    const file = 'ppt/' + key,
      slide = read(file, 'sld');
    const layout = related(file, 'slideLayout'),
      master = related(layout, 'slideMaster');
    const theme = read.parts.get(related(master, 'theme'));
    const colors: Record<string, string> = { tx1: '18181b', bg1: 'ffffff', dk1: '000000', lt1: 'ffffff' };
    for (const c of first(theme, 'clrScheme')?.children ?? []) {
      const v = c.children[0]?.attrs;
      colors[c.name] = v?.lastClr ?? v?.val;
    }
    const override = child(slide, 'clrMapOvr') ?? child(read.parts.get(layout), 'clrMapOvr');
    const mapping = child(override, 'overrideClrMapping') ?? child(read.parts.get(master), 'clrMap');
    const fmt = first(theme, 'fmtScheme');
    function color(p?: Part, placeholder?: string) {
      const paint = child(p, 'solidFill') ?? p;
      const rgb = child(paint, 'srgbClr'), scheme = child(paint, 'schemeClr');
      const key = scheme?.attrs.val ?? '';
      const value = rgb?.attrs.val ?? (key === 'phClr' ? placeholder?.slice(1) : colors[mapping?.attrs[key] ?? key]);
      if (child(rgb ?? scheme, 'alpha')?.attrs.val === '0') return;
      return value && /^[0-9a-f]{6}$/i.test(value) ? '#' + value : undefined;
    }
    function paint(sp: Part | undefined, style: Part | undefined) {
      const fillRef = child(style, 'fillRef'), lnRef = child(style, 'lnRef');
      const idx = coordinate(fillRef?.attrs.idx);
      const preset = idx > 1000 ? child(fmt, 'bgFillStyleLst')?.children[idx - 1001]
        : child(fmt, 'fillStyleLst')?.children[idx - 1];
      const themeLine = child(fmt, 'lnStyleLst')?.children[coordinate(lnRef?.attrs.idx) - 1];
      const ln = child(sp, 'ln');
      const linePart = (name: string) => child(ln, name) ?? child(themeLine, name);
      const strokeWidth = Math.max(0, coordinate(ln?.attrs.w, coordinate(themeLine?.attrs.w, 12700)));
      const pattern = linePart('prstDash')?.attrs.val;
      const dash = pattern === 'dash' || pattern === 'sysDash' ? [4, 3]
        : pattern === 'lgDash' ? [8, 3] : pattern === 'dot' || pattern === 'sysDot' ? [1, 3] : undefined;
      // A local line may override only width/dashes, leaving its theme paint intact.
      const lineColor = child(ln, 'solidFill') || child(ln, 'noFill') ? ln : themeLine;
      return {
        fill: child(sp, 'noFill') ? undefined : child(sp, 'solidFill') ? color(sp) : color(preset, color(fillRef)),
        stroke: child(lineColor, 'noFill') ? undefined : color(lineColor, color(lnRef)),
        strokeWidth,
        dash: dash?.map(v => v * strokeWidth),
        head: linePart('headEnd'),
        tail: linePart('tailEnd'),
      };
    }
    function image(path: string, p?: Part, picture?: ReturnType<typeof pictureFrame>) {
      const id = picture?.id ?? first(p, 'blip')?.attrs['r:embed'];
      if (!id) return;
      const key = related(path, 'image', id, !!picture);
      const bytes = read.media.get(key);
      if (bytes && (!picture || (/\.png$/i.test(key) && validPng(key, bytes)))) {
        images[key] ??=
          'data:image/' +
          posix.extname(key).slice(1).toLowerCase().replace(/^jpg$/, 'jpeg') +
          ';base64,' +
          bytes.toString('base64');
        return key;
      }
    }
    let background = '#ffffff',
      backdrop: string | undefined;
    const placeholders = new Map<string, { shape: Part; parent: typeof identity }>();
    // Walk only the drawing tree. Group metadata, placeholder definitions and
    // unrelated descendants must never become selectable slide objects.
    function* leaves(tree: Part | undefined, parent = identity): Generator<{ shape: Part; parent: typeof identity; fill?: Part }> {
      for (const shape of tree?.children ?? []) {
        if (shape.name === 'grpSp') {
          const group = frame(parent, child(child(shape, 'grpSpPr'), 'xfrm'));
          yield* leaves(shape, group);
        } else if (shape.name === 'AlternateContent') {
          const pair = alternative(shape);
          if (pair) yield { ...pair, parent };
        } else if (['sp', 'pic', 'graphicFrame', 'cxnSp'].includes(shape.name)) {
          yield { shape, parent };
        }
      }
    }
    const shapes = [master, layout, file].flatMap((path) => {
      const node = read.parts.get(path);
      if (!node) return [];
      const bg = first(node, 'bg');
      if (bg) {
        background = color(child(bg, 'bgPr') ?? child(bg, 'bgRef')) ?? background;
        backdrop = image(path, bg);
      }
      const tree = first(node, 'spTree');
      return Array.from(leaves(tree)).flatMap(({ shape, parent, fill }) => {
        const ph = first(shape, 'ph')?.attrs;
        const placeholder = ph?.idx ?? ph?.type ?? 'body';
        const inherited = ph && placeholders.get(placeholder);
        if (ph && path !== file) {
          placeholders.set(placeholder, { shape, parent });
          return [];
        }
        const picture = fill && pictureFrame(fill);
        const key = image(path, shape, picture);
        const local = first(shape, 'xfrm');
        const box = frame(
          local ? parent : inherited?.parent ?? parent,
          local ?? first(inherited?.shape, 'xfrm'),
          width,
          height,
        );
        const sp = child(shape, 'spPr');
        const style = child(shape, 'style') ?? child(inherited?.shape, 'style');
        const preset = child(sp, 'prstGeom');
        const type = shape.name === 'pic' ? 'pic' : preset?.attrs.prst ?? shape.name;
        const adjustment = first(preset, 'gd')?.attrs.fmla?.match(/^val (-?\d+)$/)?.[1];
        const { head, tail, ...appearance } = paint(sp, style);
        const body = child(shape, 'txBody');
        const props = first(child(body, 'lstStyle'), 'defRPr') ?? first(inherited?.shape, 'defRPr');
        const fontColor = color(props) ?? color(child(style, 'fontRef'));
        const table = first(shape, 'tbl');
        const paragraphs = descendants(shape, 'p').map((p) => {
          const pPr = child(p, 'pPr'), defaults = child(pPr, 'defRPr');
          return {
            text: slideText(p),
            align: pPr?.attrs.algn,
            spans: p.children
              .filter((n) => ['r', 'fld', 'br', 'm', 'oMath', 'oMathPara'].includes(n.name))
              .map((r) => {
                const run = child(r, 'rPr');
                return {
                  text: slideText(r),
                  color: color(run) ?? color(defaults) ?? fontColor,
                  size: coordinate(run?.attrs.sz ?? defaults?.attrs.sz) || undefined,
                  bold: (run?.attrs.b ?? defaults?.attrs.b ?? props?.attrs.b) === '1',
                  italic: (run?.attrs.i ?? defaults?.attrs.i ?? props?.attrs.i) === '1',
                };
              }),
          };
        });
        return [
          {
            shapeId: first(shape, 'cNvPr')?.attrs.id ?? '',
            kind: shape.name,
            type,
            layer: path === file ? 'slide' : path === layout ? 'layout' : 'master',
            ...geometry(
              box, preset?.attrs.prst ?? type, shape.name === 'cxnSp',
              appearance.strokeWidth, head, tail, coordinate(adjustment, 50000),
            ),
            ...appearance,
            anchor: child(body, 'bodyPr')?.attrs.anchor,
            color: fontColor,
            size: coordinate(props?.attrs.sz) || 1800,
            image: key,
            picture: key ? picture : undefined,
            paragraphs,
            text: paragraphs.map((p) => p.text).join('\n'),
            table: table && descendants(table, 'tr').map((r) => descendants(r, 'tc').map(runs)),
          },
        ];
      });
    });
    // A fallback can contain its own text copy. Only the chosen branch contributes.
    function* paragraphs(node: Part): Generator<string> {
      if (node.name === 'p') yield slideText(node);
      else if (node.name === 'AlternateContent') {
        const choice = child(node, 'Choice');
        if (choice) yield* paragraphs(choice);
      } else for (const n of node.children) yield* paragraphs(n);
    }
    return { file, background, backdrop, shapes, text: Array.from(paragraphs(slide)).join('\n') };
  });
  return { slides: pages.map((p) => p.text), pagesData: pages, width, height, images };
}
