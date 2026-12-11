import { memo, useMemo } from 'react';
import DOMPurify, { type Config } from 'dompurify';

// What a hand-written diagram needs, and nothing that can run code, restyle
// the app, reach the network or navigate the app's webview:
// - <style> inside an inline SVG applies to the whole document;
// - <a> would navigate the app window away on click;
// - <foreignObject> embeds arbitrary HTML; <image>/<img> load resources.
const PURIFY_CONFIG: Config = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true },
  // <use> (reused symbols) is safe here: sanitizeInlineSvg keeps only
  // same-document "#id" hrefs, so it can never pull in an external file.
  ADD_TAGS: ['use'],
  FORBID_TAGS: [
    'style', 'script', 'foreignObject', 'a', 'iframe', 'form', 'input', 'button', 'textarea', 'select',
    'img', 'image', 'video', 'audio', 'object', 'embed', 'link', 'meta', 'base',
  ],
};

let seq = 0;

/**
 * Sanitized HTML for one extracted `<svg>` / `<figure>` block. Ids are
 * prefixed per block (and `url(#id)` / `href="#id"` references rewritten) so
 * two diagrams that both define, say, a marker `#ah` do not pick up each
 * other's. Only same-document `#` references survive in href attributes.
 */
export function sanitizeInlineSvg(source: string, prefix: string): string {
  const fragment = DOMPurify.sanitize(source, { ...PURIFY_CONFIG, RETURN_DOM_FRAGMENT: true }) as DocumentFragment;
  const all = Array.from(fragment.querySelectorAll('*'));

  const ids = new Map<string, string>();
  for (const el of all) {
    if (el.id) {
      const next = `${prefix}-${el.id}`;
      ids.set(el.id, next);
      el.id = next;
    }
  }
  const rewrite = (value: string) =>
    value.replace(/url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/g, (m, q: string, id: string) =>
      ids.has(id) ? `url(${q}#${ids.get(id)}${q})` : m,
    );

  for (const el of all) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === 'href' || name === 'xlink:href') {
        const target = attr.value.startsWith('#') ? attr.value.slice(1) : null;
        if (target === null) el.removeAttribute(attr.name);
        else if (ids.has(target)) el.setAttribute(attr.name, `#${ids.get(target)}`);
      } else if (attr.value.includes('url(')) {
        el.setAttribute(attr.name, rewrite(attr.value));
      }
    }
  }

  // A viewBox without width/height would stretch to the column; draw it at
  // its authored size instead (CSS still caps it at the column width).
  for (const svg of Array.from(fragment.querySelectorAll('svg'))) {
    if (svg.parentElement?.closest('svg')) continue;
    const box = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
    if (box && box.length === 4 && box.every(Number.isFinite) && !svg.hasAttribute('width')) {
      svg.setAttribute('width', String(box[2]));
      svg.setAttribute('height', String(box[3]));
    }
  }

  const host = document.createElement('div');
  host.appendChild(fragment);
  return host.innerHTML;
}

/** A hand-written SVG (or figure with one) from the document, sanitized. */
export const InlineSvg = memo(function InlineSvg({ source }: { source: string }) {
  const html = useMemo(() => sanitizeInlineSvg(source, `md-svg-${++seq}`), [source]);
  if (!html.trim()) return null;
  return <div className="md-inline-svg" data-testid="inline-svg" dangerouslySetInnerHTML={{ __html: html }} />;
});
