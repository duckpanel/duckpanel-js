import { afterEach, expect, test, vi } from 'vitest';
import { watchClicks } from '../src/clicks';
import { Client, init, memoryStorage } from '../src';

const recordClick = vi.fn();
const recordActivity = vi.fn();
let stop: () => void;
afterEach(() => {
  stop?.();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

function watch(html: string) {
  document.body.innerHTML = html;
  stop = watchClicks({ recordClick, recordActivity });
  return document.body.querySelector<HTMLElement>('*:last-child')!;
}

test('only structural identifiers reach the sink', () => {
  watch('<div data-dp-name="outer"><button role="button" data-testid="pay" class="private"><span>secret</span></button></div>');
  const button = document.querySelector('button')!;
  for (const id of ['a@b.test', 'pay1', 'a'.repeat(41), 'checkout_button']) {
    button.id = id;
    document.querySelector('span')!.click();
    const suffix = id === 'checkout_button' ? '#' + id : '';
    expect(recordClick).toHaveBeenLastCalledWith(expect.objectContaining({
      target: 'button[role=button]' + suffix + '[data-testid=pay]', dead: true,
    }));
  }
  button.removeAttribute('id');
  button.setAttribute('role', 'bad1');
  button.dataset.dpName = 'x@y.test';
  button.dataset.testid = 'pay2';
  button.click();
  expect(recordClick.mock.lastCall![0].target).toBe('button');
});

test('excluded clicks are ignored', () => {
  watch('<input><textarea></textarea><div contenteditable><span></span></div><div data-dp-no-frustration><button></button></div><p>selected</p>');
  for (const node of Array.from(document.querySelectorAll<HTMLElement>('input, textarea, span, button'))) node.click();
  document.body.dispatchEvent(new MouseEvent('click', { ctrlKey: true }));
  document.body.dispatchEvent(Object.assign(new MouseEvent('click'), { touches: [{}, {}] }));
  const selection = getSelection()!;
  selection.selectAllChildren(document.querySelector('p')!);
  document.querySelector('p')!.click();
  selection.removeAllRanges();
  expect(recordClick).not.toHaveBeenCalled();
});

test('never-dead elements even with pointer cursor', () => {
  watch('<a href="#">link</a><select></select><label></label><canvas></canvas><iframe></iframe>');
  for (const node of Array.from(document.querySelectorAll<HTMLElement>('body > *'))) {
    node.style.cursor = 'pointer';
    node.click();
    expect(recordClick.mock.lastCall![0].dead).toBe(false);
  }
});

test('activity signals cancel pending dead clicks and stop restores wrappers and listeners', async () => {
  vi.stubGlobal('fetch', vi.fn());
  vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
  const methods = () => [fetch, history.pushState, history.replaceState, XMLHttpRequest.prototype.send];
  const before = methods();
  const button = watch('<button>pay</button>');
  for (const signal of [
    () => button.toggleAttribute('disabled'), () => button.append('x'),
    () => { button.firstChild!.nodeValue = 'y'; },
    () => history.pushState({}, ''), () => history.replaceState({}, ''),
    () => fetch('/'), () => new XMLHttpRequest().send(),
    ...['focusin', 'scroll', 'selectionchange'].map(name => () => document.dispatchEvent(new Event(name))),
    ...['popstate', 'hashchange'].map(name => () => window.dispatchEvent(new Event(name))),
  ]) {
    button.dispatchEvent(new MouseEvent('click'));
    recordActivity.mockClear();
    signal();
    await Promise.resolve();
    expect(recordActivity).toHaveBeenCalled();
  }
  button.dispatchEvent(new MouseEvent('click'));
  stop();
  expect(methods()).toEqual(before);
  vi.clearAllMocks();
  document.dispatchEvent(new Event('scroll'));
  button.dispatchEvent(new MouseEvent('click'));
  expect(recordActivity).not.toHaveBeenCalled();
  expect(recordClick).not.toHaveBeenCalled();
});

test('init observes clicks until opt-out or destroy', () => {
  vi.useFakeTimers();
  const original = fetch;
  const client = init({ key: 'pk_test', storage: memoryStorage() }) as Client;
  stop = () => client.destroy();
  const button = document.body.appendChild(document.createElement('button'));
  button.click();
  vi.advanceTimersByTime(1000);
  expect(client['queue'].at(-1)?.props.$kind).toBe('dead_click');
  client.optOut();
  const spy = vi.spyOn(client, 'recordClick');
  button.click();
  expect(spy).not.toHaveBeenCalled();
  client.optIn();
  button.click();
  expect(spy).toHaveBeenCalledOnce();
  client.destroy();
  expect(fetch).toBe(original);
});
