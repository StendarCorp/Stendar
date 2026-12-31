import { defaultTreeAdapter, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';

type Element = DefaultTreeAdapterTypes.Element;

function textContent(node: DefaultTreeAdapterTypes.ChildNode): string {
  if ('value' in node) return node.value;
  if ('childNodes' in node) return node.childNodes.map(textContent).join('');
  return '';
}

function labelSearch(button: Element) {
  const children = button.childNodes.filter(defaultTreeAdapter.isElementNode);
  const label = children.find(({ tagName }) => tagName === 'span');
  const shortcut = children.find(({ tagName }) => tagName === 'kbd');
  if (!label || !shortcut) return;
  label.attrs.push({ name: 'id', value: 'search-label' });
  shortcut.attrs.push({ name: 'id', value: 'search-shortcut' });
  button.attrs.push({ name: 'aria-labelledby', value: 'search-label search-shortcut' });
}

export function labelControls(html: string): string {
  const fragment = parseFragment(html);
  let heading = '';
  let example = 0;

  function visit(node: Element) {
    if (/^h[1-6]$/u.test(node.tagName)) heading = textContent(node).trim();
    if (node.tagName === 'pre') {
      const name = [`Code example ${++example}`, heading].filter(Boolean).join(' — ');
      node.attrs.push(
        { name: 'tabindex', value: '0' },
        { name: 'role', value: 'region' },
        { name: 'aria-label', value: name },
      );
    }
    if (node.tagName === 'button' && node.attrs.some(({ name }) => name === 'data-open-modal')) {
      labelSearch(node);
    }
    node.childNodes.filter(defaultTreeAdapter.isElementNode).forEach(visit);
  }

  fragment.childNodes.filter(defaultTreeAdapter.isElementNode).forEach(visit);
  return serialize(fragment);
}
