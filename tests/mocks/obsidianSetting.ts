/** Minimal Settings-tab control builders for unit tests. */

class MockComponent {
  value = "";
  inputEl = { type: "text" };
  onChangeCb: ((value: string | number | boolean) => void) | null = null;
  setValue(value: string | number | boolean): this {
    this.value = String(value);
    return this;
  }
  setPlaceholder(): this {
    return this;
  }
  setLimits(): this {
    return this;
  }
  setDynamicTooltip(): this {
    return this;
  }
  addOption(): this {
    return this;
  }
  setButtonText(): this {
    return this;
  }
  onClick(cb: () => void): this {
    this.onChangeCb = () => cb();
    return this;
  }
  onChange(cb: (value: string | number | boolean) => void): this {
    this.onChangeCb = cb;
    return this;
  }
}

export class Setting {
  static instances: Setting[] = [];
  name = "";
  desc = "";
  isHeading = false;
  controls: MockComponent[] = [];
  constructor(_containerEl: unknown) {
    Setting.instances.push(this);
  }
  setName(name: string): this {
    this.name = name;
    return this;
  }
  setDesc(desc: string): this {
    this.desc = desc;
    return this;
  }
  setHeading(): this {
    this.isHeading = true;
    return this;
  }
  addText(cb: (c: MockComponent) => void): this {
    const c = new MockComponent();
    this.controls.push(c);
    cb(c);
    return this;
  }
  addTextArea(cb: (c: MockComponent) => void): this {
    return this.addText(cb);
  }
  addSlider(cb: (c: MockComponent) => void): this {
    return this.addText(cb);
  }
  addToggle(cb: (c: MockComponent) => void): this {
    return this.addText(cb);
  }
  addDropdown(cb: (c: MockComponent) => void): this {
    return this.addText(cb);
  }
  addButton(cb: (c: MockComponent) => void): this {
    return this.addText(cb);
  }
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/");
}
