/** DOM operations on the selected document in an agent-owned guest. */
import { setTimeout as delay } from 'node:timers/promises'
import type { WebContents } from 'electron'
import type { BrowserAction } from '@deepseek-ai/dsh-client-ui-sidebar-browser/protocol'
import { z } from 'zod'
import type { BrowserDevTools } from './browser-devtools.ts'
import type { BrowserFrame, BrowserFrames } from './browser-frames.ts'

/** Fully rendered page coordinates in CSS pixels. */
const point = z.object({ x: z.number(), y: z.number() })

/** @param contents - guest. @param frames - frame registry. @param frame - document if explicitly selected.
 * @param source - page JavaScript. @returns its value.
 */
export async function evaluate(contents: WebContents, frames: BrowserFrames, frame: BrowserFrame | undefined,
  source: string): Promise<unknown> {
  return frame === undefined || frame.parentId === undefined
    ? await contents.executeJavaScriptInIsolatedWorld(1011, [{ code: source }])
    : await frames.evaluate(frame, source)
}

/** @param selector - unique selector. @param body - shell-authored operation. @returns an isolated DOM expression. */
export function elementScript(selector: string, body: string): string {
  return `(() => {
    const matches = document.querySelectorAll(${JSON.stringify(selector)});
    if (matches.length !== 1) throw new Error('Choose a selector matching exactly one element.');
    const element = matches[0];
    if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
        element.matches(':disabled,[aria-disabled=true]')) throw new Error('The element is hidden or disabled.');
    ${body}
  })()`
}

/** @param options - optional scope and bounding box filters. @returns the DOM snapshot expression. */
export function snapshotScript(options: {
  selector?: string | undefined
  query?: string | undefined
  limit?: number | undefined
  depth?: number | undefined
  boxes?: boolean | undefined
}): string {
  return `(() => {
    const options = ${JSON.stringify(options)};
    const root = options.selector ? document.querySelector(options.selector) : document.body;
    if (!root) throw new Error('The snapshot root does not exist.');
    const query = options.query?.toLowerCase();
    const elements = 'a[href],button,input,textarea,select,summary,[contenteditable],[role],[tabindex],h1,h2,h3,label';
    const normalize = value => String(value ?? '').replace(/\\s+/g, ' ').trim().slice(0, 250);
    const selectorFor = element => {
      const path = [];
      for (let node = element; node && node !== document.documentElement; node = node.parentElement) {
        if (node.id) {
          const byId = '#' + CSS.escape(node.id);
          if (document.querySelectorAll(byId).length === 1) return [byId, ...path].join(' > ');
        }
        let index = 1;
        for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++;
        path.unshift(CSS.escape(node.localName) + ':nth-child(' + index + ')');
      }
      return ['html', ...path].join(' > ');
    };
    const controls = [];
    for (const element of [root, ...root.querySelectorAll(elements)]) {
      if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
      let depth = 1;
      for (let node = element; node !== root && node.parentElement; node = node.parentElement) depth++;
      if (options.depth !== undefined && depth > options.depth) continue;
      const label = normalize(element.getAttribute('aria-label') || element.labels?.[0]?.innerText ||
        element.innerText || element.getAttribute('placeholder') || element.getAttribute('title') || element.getAttribute('name'));
      if (query && !label.toLowerCase().includes(query)) continue;
      const rect = element.getBoundingClientRect();
      controls.push({ selector: selectorFor(element), tag: element.localName, role: element.getAttribute('role'),
        label, ...(element.matches(':disabled,[aria-disabled=true]') ? { disabled: true } : {}),
        ...((element instanceof HTMLInputElement && ['radio', 'checkbox'].includes(element.type)) ? { checked: element.checked } : {}),
        ...(element instanceof HTMLSelectElement ? { options: Array.from(element.options).slice(0, 100)
          .map(option => ({ value: option.value, label: option.label, selected: option.selected, disabled: option.disabled })) } : {}),
        ...(options.boxes ? { box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } } : {}) });
      if (controls.length >= (options.limit ?? 100)) break;
    }
    return JSON.stringify({ url: location.href, title: document.title,
      text: (root.innerText ?? '').trim().slice(0, 10000), controls });
  })()`
}

/** @param args - literal wait. @param contents - guest. @param frames - document registry. @param signal - request lifetime. */
export async function waitForPage(args: Extract<BrowserAction, { action: 'wait' }>, contents: WebContents,
  frames: BrowserFrames, signal: AbortSignal): Promise<void> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(args.timeoutMs ?? 8000)])
  if ((args.condition === 'text' || args.condition === 'textGone') && args.text === undefined) throw new Error('Supply text to wait for.')
  if ((args.condition === 'visible' || args.condition === 'hidden') && args.selector === undefined) throw new Error('Supply a selector to wait for.')
  const expression = `(() => {
    const { selector, text, condition } = ${JSON.stringify(args)};
    const element = selector ? document.querySelector(selector) : document.body;
    if (condition === 'load') return document.readyState === 'complete';
    if (condition === 'visible' || condition === 'hidden') {
      const visible = Boolean(element?.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
      return condition === 'visible' ? visible : !visible;
    }
    const found = (element?.innerText ?? '').includes(text);
    return condition === 'text' ? found : !found;
  })()`
  while (true) {
    deadline.throwIfAborted()
    const frame = args.frameId === undefined ? undefined : (await frames.resolve(args.frameId)).frame
    if (await evaluate(contents, frames, frame, expression) === true) return
    await delay(100, undefined, { signal: deadline })
  }
}

/** @param input - key name or chord. @returns Electron's accelerator and modifiers. */
export function nativeKey(input: string): { key: string; character: boolean; modifiers: NonNullable<Electron.KeyboardInputEvent['modifiers']> } {
  const parts = input.split('+')
  const name = parts.pop() ?? ''
  const aliases = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' }
  const key = (aliases as Record<string, string | undefined>)[name] ?? name
  if (!/^(?:Enter|Tab|Escape|Backspace|Delete|Up|Down|Left|Right|Space|Home|End|PageUp|PageDown|F(?:[1-9]|1[0-2])|[a-z0-9])$/iu.test(key)) {
    throw new Error('Choose a named key or an alphanumeric character.')
  }
  const valid = z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).max(4).parse(parts)
  const modifier = { Alt: 'alt', Control: 'control', Meta: 'meta', Shift: 'shift' } as const
  return { key, modifiers: valid.map(value => modifier[value]),
    character: !valid.some(value => value !== 'Shift') && (key === 'Enter' || key === 'Space' || key.length === 1) }
}

/** @param field - requested control mutation. @returns a browser expression that verifies the new state. */
export function fieldScript(field: {
  selector: string
  text?: string | undefined
  values?: readonly string[] | undefined
  checked?: boolean | undefined
}): string {
  if ([field.text, field.values, field.checked].filter(value => value !== undefined).length !== 1) {
    throw new Error('Supply exactly one of text, values, or checked for each field.')
  }
  return elementScript(field.selector, `
    const field = ${JSON.stringify(field)};
    if (field.checked !== undefined) {
      if (!(element instanceof HTMLInputElement) || !['checkbox','radio'].includes(element.type))
        throw new Error('Choose a checkbox or radio control.');
      if (element.checked !== field.checked) element.click();
      return element.checked === field.checked;
    }
    if (field.values !== undefined) {
      if (!(element instanceof HTMLSelectElement)) throw new Error('Choose an HTML dropdown.');
      const desired = new Set(field.values);
      if ((!element.multiple && desired.size !== 1) || field.values.some(value =>
          !Array.from(element.options).some(option => option.value === value && !option.matches(':disabled'))))
        throw new Error('Choose enabled options compatible with this dropdown.');
      for (const option of element.options) option.selected = desired.has(option.value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return Array.from(element.selectedOptions).length === desired.size
        && Array.from(element.selectedOptions).every(option => desired.has(option.value));
    }
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) &&
        !element.isContentEditable) throw new Error('Choose an editable text control.');
    if (element.readOnly) throw new Error('The selected field is read-only.');
    element.focus();
    if (element.isContentEditable) element.textContent = field.text;
    else {
      if (!['text', 'search', 'url', 'tel', 'email', 'password', 'number', 'textarea'].includes(element.type))
        throw new Error('Choose a text field.');
      const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, field.text);
    }
    element.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true,
      inputType: 'insertReplacementText', data: field.text }));
    return (element.isContentEditable ? element.textContent : element.value) === field.text;
  `)
}

/** Resolve an optional document and keep its parent routes for embedded geometry. */
export type FrameSelection = Awaited<ReturnType<BrowserFrames['resolve']>>

/** Element rectangle in CSS pixels. */
export const elementBounds = z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() })
type Bounds = z.infer<typeof elementBounds>
const embedding = elementBounds.extend({ scaleX: z.number().positive(), scaleY: z.number().positive() })

/** Crop an element to an embedding viewport before translating to the parent document. */
function intersect(bounds: Bounds, viewport: Bounds): Bounds {
  const x = Math.max(bounds.x, viewport.x)
  const y = Math.max(bounds.y, viewport.y)
  const width = Math.min(bounds.x + bounds.width, viewport.x + viewport.width) - x
  const height = Math.min(bounds.y + bounds.height, viewport.y + viewport.height) - y
  if (width <= 0 || height <= 0) throw new Error('The element is outside its iframe viewport.')
  return { x, y, width, height }
}

async function mapToRoot<T extends z.infer<typeof point>>(frames: BrowserFrames, selection: FrameSelection, initial: T,
  map: (current: T, box: z.infer<typeof embedding>) => T): Promise<T> {
  let coordinates = initial
  let child = selection.frame
  while (child.parentId !== undefined) {
    const parent = selection.tree.get(child.parentId)
    if (parent === undefined) throw new Error('The embedding browser document changed. Choose a live frame again.')
    const box = embedding.parse(await frames.frameOwner(child, parent, `function () {
      this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = this.getBoundingClientRect();
      const scaleX = r.width / this.offsetWidth;
      const scaleY = r.height / this.offsetHeight;
      return { x: r.x + this.clientLeft * scaleX, y: r.y + this.clientTop * scaleY,
        width: this.clientWidth * scaleX, height: this.clientHeight * scaleY, scaleX, scaleY };
    }`))
    coordinates = map(coordinates, box)
    child = parent
  }
  return coordinates
}

/**
 * Capture the portion of a selected element painted within its iframe and any embedding frame.
 * @param contents - guest.
 * @param frames - document registry.
 * @param selection - optional explicit frame selection.
 * @param selector - element to capture.
 * @returns element bounds in page coordinates.
 */
export async function screenshotBounds(contents: WebContents, frames: BrowserFrames, selection: FrameSelection | undefined,
  selector: string): Promise<Bounds> {
  const frame = selection?.frame
  const embedded = frame?.parentId !== undefined
  const result = await evaluate(contents, frames, frame, elementScript(selector, `
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
      scrollX, scrollY, innerWidth, innerHeight };
  `))
  const measured = elementBounds.extend({ scrollX: z.number(), scrollY: z.number(),
    innerWidth: z.number().positive(), innerHeight: z.number().positive() }).parse(result)
  if (selection === undefined || !embedded) {
    return { x: measured.x + measured.scrollX, y: measured.y + measured.scrollY, width: measured.width, height: measured.height }
  }
  const clipped = intersect(measured, { x: 0, y: 0, width: measured.innerWidth, height: measured.innerHeight })
  const bounds = await mapToRoot(frames, selection, clipped, (rect, box) => intersect({
    x: box.x + rect.x * box.scaleX, y: box.y + rect.y * box.scaleY,
    width: rect.width * box.scaleX, height: rect.height * box.scaleY,
  }, box))
  const origin = point.parse(await evaluate(contents, frames, undefined, '({ x: scrollX, y: scrollY })'))
  return { ...bounds, x: bounds.x + origin.x, y: bounds.y + origin.y }
}

/** @param contents - guest. @param frames - registry. @param selection - document. @param selector - target. @returns viewport point. */
export async function clickPoint(contents: WebContents, frames: BrowserFrames, selection: FrameSelection | undefined,
  selector: string): Promise<z.infer<typeof point>> {
  const position = point.parse(await evaluate(contents, frames, selection?.frame, elementScript(selector, `
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = element.getBoundingClientRect();
    const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
    const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
    const hit = document.elementFromPoint(x, y);
    if (!hit || !element.contains(hit)) throw new Error('The element is covered or outside the viewport.');
    return { x, y };
  `)))
  return selection === undefined ? position : await mapToRoot(frames, selection, position, (coord, box) => ({
    x: box.x + coord.x * box.scaleX, y: box.y + coord.y * box.scaleY,
  }))
}

/** @param cdp - CDP session. @param from - source viewport point. @param to - destination. @param signal - request lifetime. */
export async function dragPointer(cdp: BrowserDevTools, from: z.infer<typeof point>, to: z.infer<typeof point>,
  signal: AbortSignal): Promise<void> {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 })
  try {
    for (let step = 1; step <= 8; step++) {
      signal.throwIfAborted()
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 1,
        x: from.x + (to.x - from.x) * step / 8, y: from.y + (to.y - from.y) * step / 8 })
    }
  } finally { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', clickCount: 1 }) }
}
