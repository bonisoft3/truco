import { SaxesParser } from "saxes";

export type XmlElement = {
  name: string;
  local: string;
  prefix: string;
  uri: string;
  attrs: Record<string, string>;
  children: (XmlElement | string)[];
};

const MAX_XML_BYTES = 16_384;
const MAX_XML_DEPTH = 16;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_NAME = /^[A-Za-z_:][A-Za-z0-9._:-]*$/;
const encoder = new TextEncoder();
const NODE_BRANDS = new WeakSet<object>();

export type XmlNode = { readonly xml: string };
export type XmlChild = XmlNode | string | false | null | undefined;

export function escXml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function renderTag(
  name: string,
  attrs: Record<string, string | number | undefined> = {},
  children: XmlChild[],
): string {
  if (!name || !VALID_NAME.test(name)) throw new Error(`Invalid XML element name: ${name}`);
  let out = `<${name}`;
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined) continue;
    if (!k || !VALID_NAME.test(k)) throw new Error(`Invalid XML attribute name: ${k}`);
    out += ` ${k}="${escXml(String(v))}"`;
  }
  let body = "";
  for (const c of children) {
    if (c === false || c === null || c === undefined) continue;
    if (typeof c === "string") body += escXml(c);
    else if (typeof c === "object" && NODE_BRANDS.has(c)) body += c.xml;
    else throw new TypeError("XML child must be string or node()");
  }
  return body ? `${out}>${body}</${name}>` : `${out}/>`;
}

export function node(name: string, attrs: Record<string, string | number | undefined> = {}, ...children: XmlChild[]): XmlNode {
  const fragment = Object.freeze({xml: renderTag(name, attrs, children)});
  NODE_BRANDS.add(fragment);
  return fragment;
}

export function el(name: string, attrs: Record<string, string | number | undefined> = {}, ...children: XmlChild[]): string {
  return renderTag(name, attrs, children);
}

/** Parses one complete namespace-aware XMPP stanza/frame via saxes, returning null on malformed or disallowed input. */
export function parseXml(source: string): XmlElement | null {
  if (typeof source !== "string") return null;
  if (encoder.encode(source).byteLength > MAX_XML_BYTES) return null;
  const parser = new SaxesParser({xmlns: true, position: true});
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;
  let failed = false;

  parser.on("error", () => {
    failed = true;
  });
  parser.on("doctype", () => {
    failed = true;
  });
  parser.on("processinginstruction", () => {
    failed = true;
  });
  parser.on("opentag", tag => {
    if (failed) return;
    if (stack.length >= MAX_XML_DEPTH) {
      failed = true;
      return;
    }
    const attrs: Record<string, string> = Object.create(null);
    for (const [k, attr] of Object.entries(tag.attributes)) {
      if (UNSAFE_KEYS.has(k)) {
        failed = true;
        return;
      }
      attrs[k] = attr.value;
    }
    const node: XmlElement = {name: tag.name, local: tag.local, prefix: tag.prefix, uri: tag.uri, attrs, children: []};
    if (stack.length > 0) stack[stack.length - 1].children.push(node);
    else root = node;
    stack.push(node);
  });
  const appendText = (text: string) => {
    if (failed) return;
    const current = stack[stack.length - 1];
    if (!current) {
      if (text.trim()) failed = true;
      return;
    }
    const last = current.children[current.children.length - 1];
    if (typeof last === "string") current.children[current.children.length - 1] = last + text;
    else current.children.push(text);
  };
  parser.on("text", appendText);
  parser.on("cdata", appendText);
  parser.on("closetag", () => {
    stack.pop();
  });

  try {
    parser.write(source).close();
  } catch {
    return null;
  }
  return !failed && root && stack.length === 0 ? root : null;
}

export function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon >= 0 ? name.slice(colon + 1) : name;
}

export function child(node: XmlElement, name: string, xmlns?: string): XmlElement | undefined {
  return node.children.find((c): c is XmlElement =>
    typeof c !== "string" && c.local === name && (xmlns === undefined || c.uri === xmlns)
  );
}

export function childrenNamed(node: XmlElement, name: string): XmlElement[] {
  return node.children.filter((c): c is XmlElement => typeof c !== "string" && c.local === name);
}

export function textOf(node: XmlElement | undefined): string {
  if (!node) return "";
  return node.children.map(c => typeof c === "string" ? c : textOf(c)).join("");
}
