// 鼠标键按着的记账（MouseHeld）。安卓端写在 RemoteStageView.kt 里、没有单元测试，这里按它的规则补上，
// 加上鸿蒙这边要的：被系统打断（Cancel）、画面区销毁时全部松开，漏掉松开后再按不会一直被吞，断线清掉记录后照常按下
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MouseHeld } from '../entry/src/main/ets/logic/MouseHeld';
import { BUTTON_LEFT, BUTTON_MIDDLE, BUTTON_RIGHT } from '../entry/src/main/ets/protocol/Protocol';
import type { RemotePoint } from '../entry/src/main/ets/logic/RemotePoint';

interface Sent {
  x: number;
  y: number;
  button: number;
  down: boolean;
}

function setup(): { held: MouseHeld; sent: Sent[] } {
  const sent: Sent[] = [];
  const held = new MouseHeld((p: RemotePoint, button: number, down: boolean) => {
    sent.push({ x: p.x, y: p.y, button, down });
  });
  return { held, sent };
}

/** 落在画面里的按下：贴不贴边都换得出这个位置 */
function inside(x: number, y: number): (clampEdge: boolean) => RemotePoint | null {
  return () => ({ x, y });
}

/** 落在黑边上的按下：只有贴边时才换得出（贴到边上的 edge） */
function onBorder(edge: RemotePoint): (clampEdge: boolean) => RemotePoint | null {
  return (clampEdge: boolean) => (clampEdge ? edge : null);
}

test('按下、松开原样发出去，位掩码跟着变', () => {
  const { held, sent } = setup();
  assert.equal(held.press(BUTTON_LEFT, inside(0.2, 0.3)), true);
  assert.equal(held.mask, 1 << BUTTON_LEFT);
  assert.equal(held.pressed, true);
  held.release(BUTTON_LEFT, { x: 0.4, y: 0.5 });
  assert.equal(held.mask, 0);
  assert.equal(held.pressed, false);
  assert.deepEqual(sent, [
    { x: 0.2, y: 0.3, button: BUTTON_LEFT, down: true },
    { x: 0.4, y: 0.5, button: BUTTON_LEFT, down: false }
  ]);
});

test('第一个键落在黑边上不算；已经按着别的键时贴边算', () => {
  const { held, sent } = setup();
  const asked: boolean[] = [];
  const border = (clampEdge: boolean): RemotePoint | null => {
    asked.push(clampEdge);
    return clampEdge ? { x: 1, y: 0.5 } : null;
  };
  assert.equal(held.press(BUTTON_RIGHT, border), false);
  assert.equal(held.mask, 0);
  assert.deepEqual(sent, []);
  held.press(BUTTON_LEFT, inside(0.5, 0.5));
  assert.equal(held.press(BUTTON_RIGHT, border), true);
  assert.deepEqual(asked, [false, true]);
  assert.equal(held.mask, (1 << BUTTON_LEFT) | (1 << BUTTON_RIGHT));
  assert.deepEqual(sent[1], { x: 1, y: 0.5, button: BUTTON_RIGHT, down: true });
});

test('第二个键：左键按着再按右键，各自松开', () => {
  const { held, sent } = setup();
  held.press(BUTTON_LEFT, inside(0.1, 0.1));
  held.press(BUTTON_RIGHT, inside(0.2, 0.2));
  assert.equal(held.mask, (1 << BUTTON_LEFT) | (1 << BUTTON_RIGHT));
  held.release(BUTTON_RIGHT, { x: 0.3, y: 0.3 });
  assert.equal(held.mask, 1 << BUTTON_LEFT);
  // 没按着的键松开不管
  held.release(BUTTON_MIDDLE, { x: 0.3, y: 0.3 });
  held.release(BUTTON_LEFT, { x: 0.4, y: 0.4 });
  assert.equal(held.mask, 0);
  assert.deepEqual(sent.map((s: Sent) => `${s.button}${s.down ? '按' : '松'}`), ['0按', '2按', '2松', '0松']);
});

test('被系统打断（Cancel）、画面区销毁时：还按着的键都在最后知道的位置松开，只松一次', () => {
  const { held, sent } = setup();
  held.press(BUTTON_LEFT, inside(0.1, 0.1));
  held.press(BUTTON_MIDDLE, inside(0.2, 0.2));
  held.moved({ x: 0.6, y: 0.7 });
  held.releaseAll();
  assert.equal(held.mask, 0);
  assert.deepEqual(sent.slice(2), [
    { x: 0.6, y: 0.7, button: BUTTON_LEFT, down: false },
    { x: 0.6, y: 0.7, button: BUTTON_MIDDLE, down: false }
  ]);
  held.releaseAll();
  assert.equal(sent.length, 4);
  // 打断后照常能按
  assert.equal(held.press(BUTTON_LEFT, inside(0.5, 0.5)), true);
  assert.equal(held.mask, 1 << BUTTON_LEFT);
});

test('松开的位置换不出来时用最后知道的位置', () => {
  const { held, sent } = setup();
  held.press(BUTTON_LEFT, inside(0.1, 0.1));
  held.moved({ x: 0.8, y: 0.9 });
  held.release(BUTTON_LEFT, null);
  assert.deepEqual(sent[1], { x: 0.8, y: 0.9, button: BUTTON_LEFT, down: false });
});

test('漏掉了松开又收到同一个键的按下：先补发松开再照常按下，不会从此一直被吞', () => {
  const { held, sent } = setup();
  held.press(BUTTON_LEFT, inside(0.1, 0.1));
  // 松开没收到（比如被打断时没报），又按了一次：先在最后知道的位置补发松开
  assert.equal(held.press(BUTTON_LEFT, inside(0.5, 0.5)), true);
  assert.deepEqual(sent[1], { x: 0.1, y: 0.1, button: BUTTON_LEFT, down: false });
  assert.equal(held.press(BUTTON_LEFT, inside(0.6, 0.6)), true);
  held.release(BUTTON_LEFT, { x: 0.6, y: 0.6 });
  assert.equal(held.mask, 0);
  assert.deepEqual(sent.map((s: Sent) => s.down), [true, false, true, false, true, false]);
  // 只有这个键记着按着时，它再落在黑边上按下：补发松开（电脑上不会一直按着），按下不贴边、不算
  held.press(BUTTON_RIGHT, inside(0.5, 0.5));
  assert.equal(held.press(BUTTON_RIGHT, onBorder({ x: 1, y: 0.5 })), false);
  assert.equal(held.mask, 0);
  assert.deepEqual(sent[sent.length - 1], { x: 0.5, y: 0.5, button: BUTTON_RIGHT, down: false });
});

test('画面连接没了清掉记录：不发松开，之后的按下照常发、不贴边', () => {
  const { held, sent } = setup();
  held.press(BUTTON_LEFT, inside(0.1, 0.1));
  held.press(BUTTON_RIGHT, inside(0.2, 0.2));
  held.clear();
  assert.equal(held.mask, 0);
  assert.equal(held.pressed, false);
  assert.equal(sent.length, 2);
  // 清掉后松开没按着的键、全部松开都不发
  held.release(BUTTON_LEFT, { x: 0.3, y: 0.3 });
  held.releaseAll();
  assert.equal(sent.length, 2);
  assert.equal(held.press(BUTTON_LEFT, onBorder({ x: 0, y: 0.5 })), false);
  assert.equal(held.press(BUTTON_LEFT, inside(0.4, 0.4)), true);
  assert.deepEqual(sent[2], { x: 0.4, y: 0.4, button: BUTTON_LEFT, down: true });
});
