import { SaxesParser } from 'saxes';

/** An element with its exact offsets in the source text, so edits can leave everything else untouched. */
export interface XmlElement {
  name: string;
  text: string;
  start: number;
  openEnd: number;
  closeStart: number;
  end: number;
  children: XmlElement[];
}

export class XmlError extends Error {}

export function parseXml(source: string): XmlElement {
  const parser = new SaxesParser({ xmlns: false });
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  let failure: Error | undefined;

  parser.on('error', (e) => { failure ??= e; });
  parser.on('opentag', (tag) => {
    const openEnd = parser.position;
    const element: XmlElement = {
      name: tag.name, text: '', start: source.lastIndexOf('<', openEnd - 1),
      openEnd, closeStart: openEnd, end: openEnd, children: [],
    };
    const parent = stack.at(-1);
    if (parent) parent.children.push(element);
    else root = element;
    stack.push(element);
  });
  const addText = (t: string) => { const top = stack.at(-1); if (top) top.text += t; };
  parser.on('text', addText);
  parser.on('cdata', addText);
  parser.on('closetag', (tag) => {
    const element = stack.pop();
    if (!element || tag.isSelfClosing) return;
    element.end = parser.position;
    element.closeStart = source.lastIndexOf('<', element.end - 1);
  });

  parser.write(source).close();
  if (failure) throw new XmlError(failure.message);
  if (!root) throw new XmlError('The file has no XML content.');
  return root;
}

export function child(element: XmlElement, name: string): XmlElement | undefined {
  return element.children.find((c) => c.name === name);
}

export function childText(element: XmlElement, name: string): string | undefined {
  return child(element, name)?.text.trim();
}
