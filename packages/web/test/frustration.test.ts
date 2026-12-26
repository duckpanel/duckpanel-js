import { frustrationTarget } from '../../internal/frustration';
import { afterEach, expect, test } from 'vitest';
import { Client, memoryStorage } from '../src';

let client: Client;
afterEach(() => client.destroy());

function setup(frustration = true) {
  let now = 0;
  client = new Client({ key: 'pk_test', storage: memoryStorage(), clock: () => now, performanceSampleRate: 0, frustration });
  return {
    click(target = 'button', x = 20, dead = true) {
      client.recordClick({ target, x, y: -1, width: 300, height: 100, dead });
    },
    advance(ms = 1000) { now += ms; client.checkDue(); },
    events: () => client['queue'].map(e => e.props),
  };
}

test('rage uses first position, suppresses dead clicks and caps the count', () => {
  const { click, advance, events } = setup();
  client.screen('cart');
  client.group('team', 'one');
  click();
  for (let i = 0; i < 51; i++) { advance(999); click('other', 50); }
  expect(events()).toEqual([]);
  advance();
  expect(events()).toEqual([expect.objectContaining({
    $kind: 'rage_click', $target: 'button', $x: 67, $y: 0, $count: 50, $screen_name: 'cart', $session_start: true,
  })]);
  expect(events()[0]).not.toHaveProperty('$groups');
});

test('distance from first, long gaps and activity break dead candidates without false rage', () => {
  const { click, advance, events } = setup();
  click();
  client.recordActivity();
  click('second', 40);
  click('third', 51, false);
  expect(events()).toEqual([]);
  advance(1001);
  click('fourth', 400);
  advance();
  expect(events()).toEqual([
    expect.objectContaining({ $kind: 'dead_click', $target: 'second' }),
    expect.objectContaining({ $kind: 'dead_click', $x: 1000 }),
  ]);
});

test('target cooldown and session limit', () => {
  const { click, advance, events } = setup();
  click(); advance(); click(); advance();
  expect(events()).toHaveLength(1);
  advance(3000); click(); advance();
  expect(events()).toHaveLength(2);
  for (let i = 0; i < 10; i++) { click(String(i)); advance(); }
  expect(events()).toHaveLength(10);
  client.reset(); click(); advance();
  expect(events()).toHaveLength(11);
});

test.each([true, false])('opt-out drops pending clicks, enabled=%s', enabled => {
  const { click, advance, events } = setup(enabled);
  click(); client.optOut(); click(); client.optIn(); advance();
  expect(events()).toEqual([]);
  click(); advance();
  expect(events()).toHaveLength(enabled ? 1 : 0);
});

test('formatter masks route identifiers and limits structural targets', () => {
  expect(frustrationTarget({ tag: 'button', id: '123', name: 'abcdef123456' }))
    .toBe('button#*[data-dp-name=*]');
  expect(frustrationTarget({ tag: 'button', id: 'button-0' })).toBe('button#button-0');
  expect(frustrationTarget({ tag: 'button', role: 'a'.repeat(150) })).toHaveLength(120);
});

test('two nearby dead clicks close together after the second click', () => {
  const { click, advance, events } = setup();
  click('first'); advance(700); click('second'); advance(999);
  expect(events()).toEqual([]);
  advance(1);
  expect(events().map(p => p.$target)).toEqual(['first', 'second']);
});
