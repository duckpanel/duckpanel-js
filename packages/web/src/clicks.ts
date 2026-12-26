import { frustrationTarget, type Click } from '../../internal/frustration';

function identifier(value: string | null | undefined) {
  return value && /^[A-Za-z][A-Za-z_-]{0,39}$/.test(value) ? value : undefined;
}

export function watchClicks(sink: { recordClick(click: Click): void; recordActivity(): void }) {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined' ||
      typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};

  let pending: ReturnType<typeof setTimeout> | undefined;
  const observer = new MutationObserver(activity);
  function clear() {
    observer.disconnect();
    clearTimeout(pending);
    pending = undefined;
  }
  function activity() {
    if (pending === undefined) return;
    clear();
    sink.recordActivity();
  }

  function click(event: MouseEvent) {
    const hit = event.target;
    if (!(hit instanceof Element) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        ('touches' in event && (event.touches as TouchList).length > 1) ||
        ('isPrimary' in event && event.isPrimary === false && (event as PointerEvent).pointerType === 'touch') ||
        hit.closest('[data-dp-no-frustration], textarea, [contenteditable]:not([contenteditable=false])') ||
        (hit instanceof HTMLInputElement && !/^(button|submit|reset|checkbox|radio|image)$/.test(hit.type))) return;
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed && selection.rangeCount && selection.getRangeAt(0).intersectsNode(hit)) return;

    const action = hit.closest('button, a, [role=button], [role=link], [onclick]');
    const element = action ?? hit;
    const named = element.closest('[data-dp-name], [data-testid]');
    const role = element.getAttribute('role');
    const target = frustrationTarget({
      tag: element.localName,
      role: role && /^[a-z]+$/.test(role) ? role : undefined,
      id: identifier(element.id),
      name: identifier(named?.getAttribute('data-dp-name')),
      testId: identifier(named?.getAttribute('data-testid')),
    });
    const dead = !hit.closest('a[href], input, select, textarea, label, canvas, iframe') &&
      (element.matches('button, [role=button], [role=link], [onclick]') || getComputedStyle(element).cursor === 'pointer');
    sink.recordClick({ target, dead, x: event.clientX, y: event.clientY, width: innerWidth, height: innerHeight });
    if (dead) {
      observer.observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
      clearTimeout(pending);
      pending = setTimeout(clear, 1100);
    }
  }

  document.addEventListener('click', click, { capture: true, passive: true });
  const cleanup: (() => void)[] = [];
  for (const name of ['focusin', 'scroll', 'selectionchange', 'popstate', 'hashchange']) {
    window.addEventListener(name, activity, true);
    cleanup.push(() => window.removeEventListener(name, activity, true));
  }

  function wrap<T, K extends keyof T>(object: T, key: K) {
    const original = object[key];
    if (typeof original !== 'function') return;
    const wrapped = new Proxy(original, {
      apply(fn, receiver, args) {
        activity();
        return Reflect.apply(fn, receiver, args);
      },
    });
    object[key] = wrapped;
    cleanup.push(() => { if (object[key] === wrapped) object[key] = original; });
  }
  wrap(history, 'pushState');
  wrap(history, 'replaceState');
  wrap(globalThis, 'fetch');
  if (typeof XMLHttpRequest !== 'undefined') wrap(XMLHttpRequest.prototype, 'send');

  return () => {
    clear();
    document.removeEventListener('click', click, true);
    for (const restore of cleanup) restore();
  };
}
