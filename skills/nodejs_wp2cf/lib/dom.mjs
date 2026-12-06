// HTML5 DOM helpers on parse5 (spec parser) + domhandler nodes (via parse5-htmlparser2-tree-adapter) + css-select.
// Behaviour mirrors PHP 8.4's Dom\HTMLDocument as used by php_wp2cf: scripting OFF while parsing, querySelector does not
// look inside <template> content, textContent skips template content, and the serializer follows the HTML5 fragment
// serialization algorithm exactly as lexbor does it (attribute values escape only & " and U+00A0, unlike parse5 8,
// which also escapes < and >) so that both editions write byte-identical HTML.
import { parse } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';
import { selectAll, selectOne, is } from 'css-select';
import * as DU from 'domutils';

export const isEl = (n) => n && (n.type === 'tag' || n.type === 'script' || n.type === 'style');
const isTemplateContent = (n) => n && n.type === 'root' && n.parent && n.parent.name === 'template';
/** children as the DOM sees them: a <template>'s content fragment is not a child */
const kidsOf = (n) => (n.name === 'template' ? [] : n.children || []);

// css-select adapter = domutils, but never descending into <template> content (same as querySelectorAll in a browser/PHP)
const csAdapter = {
  ...DU,
  isTag: isEl,
  getChildren: (n) => kidsOf(n),
  existsOne: (test, elems) => elems.some((e) => isEl(e) && (test(e) || DU.existsOne(test, kidsOf(e)))),
  findAll: (test, nodes) => {
    const out = [];
    const walk = (list) => { for (const n of list) { if (!isEl(n)) continue; if (test(n)) out.push(n); walk(kidsOf(n)); } };
    walk(nodes);
    return out;
  },
  findOne: (test, nodes) => {
    for (const n of nodes) {
      if (!isEl(n)) continue;
      if (test(n)) return n;
      const f = csAdapter.findOne(test, kidsOf(n));
      if (f) return f;
    }
    return null;
  },
};
const csOpts = { adapter: csAdapter, xmlMode: false };

export class Doc {
  constructor(html) {
    this.root = parse(html, { treeAdapter: adapter, scriptingEnabled: false });
    this.documentElement = this.root.children.find((n) => n.name === 'html') || null;
    const de = this.documentElement ? this.documentElement.children : [];
    this.head = de.find((n) => n.name === 'head') || null;
    this.body = de.find((n) => n.name === 'body') || null;
  }
}
export const dom = (html) => new Doc(html);

const rootOf = (n) => (n instanceof Doc ? n.root : n);
export function qsa(n, sel) { try { return selectAll(sel, rootOf(n), csOpts); } catch { return []; } }
export function qs(n, sel) { try { return selectOne(sel, rootOf(n), csOpts); } catch { return null; } }
export function matches(el, sel) { try { return is(el, sel, csOpts); } catch { return false; } }
export function closest(el, sel) { for (let c = el; c && isEl(c); c = c.parent) if (matches(c, sel)) return c; return null; }
export const attr = (el, name) => (el && el.attribs && Object.hasOwn(el.attribs, name) ? el.attribs[name] : null);
export const setAttr = (el, name, v) => { el.attribs[name] = String(v); };
export const removeAttr = (el, name) => { delete el.attribs[name]; };
export const kids = (el) => kidsOf(el).filter(isEl);
export function remove(n) { if (n.parent) DU.removeElement(n); }
export function replaceWithComment(n, text) { const c = adapter.createCommentNode(text); DU.replaceElement(n, c); return c; }
export function textContent(n) {
  if (n.type === 'text' || n.type === 'comment' || n.type === 'cdata') return n.type === 'comment' ? '' : n.data;
  let s = '';
  for (const c of kidsOf(n)) if (c.type !== 'comment' && c.type !== 'directive') s += textContent(c);
  return s;
}
export function ownText(el) { let t = ''; for (const c of kidsOf(el)) if (c.type === 'text') t += c.data; return t; }

// ---------- serializer (HTML5 fragment serialization, lexbor flavour) ----------
const VOID = new Set(['area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'frame', 'hr', 'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW = new Set(['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);
const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/ /g, '&nbsp;').replace(/"/g, '&quot;');
const escText = (s) => s.replace(/&/g, '&amp;').replace(/ /g, '&nbsp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function ser(n, out, parentName) {
  switch (n.type) {
    case 'text': out.push(RAW.has(parentName) ? n.data : escText(n.data)); return;
    case 'comment': out.push('<!--' + n.data + '-->'); return;
    case 'directive': out.push('<' + n.data + '>'); return;
    case 'cdata': for (const c of n.children) ser(c, out, parentName); return;
    case 'root': for (const c of n.children) ser(c, out, parentName); return;
  }
  if (!isEl(n)) return;
  const name = n.name;
  out.push('<' + name);
  const pre = n['x-attribsPrefix'] || {};
  for (const [k, v] of Object.entries(n.attribs)) out.push(' ' + (pre[k] ? pre[k] + ':' + k : k) + '="' + escAttr(v) + '"');
  out.push('>');
  if (VOID.has(name)) return;
  inner(n, out);
  out.push('</' + name + '>');
}
function inner(n, out) {
  const list = n.name === 'template' ? (n.children[0] && isTemplateContent(n.children[0]) ? n.children[0].children : n.children) : n.children;
  for (const c of list) ser(c, out, n.name);
}
export function outerHTML(n) { const o = []; ser(n, o, null); return o.join(''); }
export function innerHTML(n) { const o = []; inner(n, o); return o.join(''); }
export function attrsJson(el) { return JSON.stringify(el.attribs); }
export const isSame = (a, b) => a === b;
