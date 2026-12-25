/** Minimal DOM-like element stub used by Obsidian runtime mocks. */

export class MockElement {
  tagName: string;
  parent: MockElement | null = null;
  children: MockElement[] = [];
  style: Record<string, string> = {};
  className = "";
  id = "";
  textContent = "";
  title = "";
  checked = false;
  type = "";
  value = "";
  onclick: (() => void) | null = null;
  onchange: (() => void) | null = null;

  constructor(tag = "div") {
    this.tagName = tag;
  }

  empty(): void {
    this.children = [];
    this.textContent = "";
  }

  createEl(
    tag: string,
    opts?: { text?: string; cls?: string; type?: string; attr?: Record<string, string> }
  ): MockElement {
    const el = new MockElement(tag);
    if (opts?.text !== undefined) el.textContent = opts.text;
    if (opts?.cls !== undefined) el.className = opts.cls;
    if (opts?.type !== undefined) el.type = opts.type;
    el.parent = this;
    this.children.push(el);
    return el;
  }

  createSpan(opts?: { text?: string; cls?: string }): MockElement {
    return this.createEl("span", opts);
  }

  appendText(text: string): void {
    this.textContent += text;
  }

  appendChild(el: MockElement): MockElement {
    el.parent = this;
    this.children.push(el);
    return el;
  }

  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(
      (child) => child !== this
    );
    this.parent = null;
  }

  addClass(cls: string): void {
    this.className = this.className ? `${this.className} ${cls}` : cls;
  }

  setText(text: string): void {
    this.textContent = text;
  }
}

