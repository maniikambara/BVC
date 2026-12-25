// Turns the text of a message into elements. Text from people only ever becomes text nodes, never
// HTML, so a message can't put code on the page.
import { h } from "./api.js";

const INLINE = /`([^`\n]+)`|\*\*([^\n]+?)\*\*|~~([^\n]+?)~~|(?<![\w*])\*([^\s*][^*\n]*)\*|(?<!\w)_([^\s_][^_\n]*)_(?!\w)|<@(\d+|everyone)>|(https?:\/\/[^\s<>"`]+)/;

/** A link without the punctuation that ends the sentence around it. */
function trimLink(url) {
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    if (/[.,;:!?'"]/.test(last)) end--;
    else if (last === ")" && !url.slice(0, end).includes("(")) end--;
    else return url.slice(0, end);
  }
}

function safeUrl(text) {
  try {
    const url = new URL(text);
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function inline(text, mention, out = []) {
  let rest = text;
  while (rest) {
    const m = INLINE.exec(rest);
    if (!m) { out.push(rest); break; }
    if (m.index) out.push(rest.slice(0, m.index));
    let used = m[0].length;
    const [, code, bold, strike, star, under, who, link] = m;
    if (code != null) out.push(h("code", {}, code));
    else if (bold != null) out.push(h("strong", {}, ...inline(bold, mention)));
    else if (strike != null) out.push(h("s", {}, ...inline(strike, mention)));
    else if (star != null || under != null) out.push(h("em", {}, ...inline(star ?? under, mention)));
    else if (who != null) out.push(mention(who));
    else {
      const shown = trimLink(link);
      const url = safeUrl(shown);
      used = shown.length;
      out.push(url ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer nofollow" }, shown) : shown);
    }
    rest = rest.slice(m.index + used);
  }
  return out;
}

/** `mention(id)` makes the element for `<@id>`. */
export function formatted(text, mention) {
  const box = document.createDocumentFragment();
  // Odd parts are between ``` marks.
  text.split(/```(?:[a-z0-9+#-]{1,20}\n)?([\s\S]+?)```/i).forEach((part, i) => {
    if (i % 2) return box.append(h("pre", {}, h("code", {}, part.replace(/^\n|\n$/g, ""))));
    let list = null;
    let quote = null;
    const lines = part.split("\n");
    lines.forEach((line, n) => {
      const item = /^\s*[-*] (.+)$/.exec(line);
      const quoted = /^> ?(.*)$/.exec(line);
      if (item) {
        if (!list) box.append(list = h("ul", {}));
        list.append(h("li", {}, ...inline(item[1], mention)));
      } else if (quoted) {
        if (!quote) box.append(quote = h("blockquote", {}));
        else quote.append(h("br"));
        quote.append(...inline(quoted[1], mention));
      } else {
        const afterBlock = list || quote;
        list = quote = null;
        if (n && !afterBlock) box.append(h("br"));
        box.append(...inline(line, mention));
        return;
      }
      if (!item) list = null;
      if (!quoted) quote = null;
    });
  });
  return box;
}

/** The text without marks, for notifications and previews. */
export const plain = (text, nameOf) => text
  .replace(/```[a-z0-9+#-]*\n?|```|\*\*|~~|`/gi, "")
  .replace(/<@(\d+|everyone)>/g, (_, id) => `@${nameOf(id)}`)
  .replace(/\s+/g, " ").trim();

/** The first link in a message that isn't inside code. */
export const firstLink = (text) => {
  const m = /https:\/\/[^\s<>"`]+/.exec(text.replace(/```[\s\S]*?```|`[^`]*`/g, ""));
  return m && safeUrl(trimLink(m[0]));
};
