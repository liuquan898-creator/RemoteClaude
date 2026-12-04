// 对照 android/app/src/test/.../input/HardwareKeysTest.kt 里鼠标的两条（mouseButtons、mouseWheel），
// 加上 Ctrl+滚轮缩放的倍数。鸿蒙的滚轮轴值一格是 45（见 MouseInput.AXIS_PER_NOTCH），向下滚为正
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MouseButtons, MouseInput } from '../entry/src/main/ets/logic/MouseInput';
import { BUTTON_LEFT, BUTTON_MIDDLE, BUTTON_RIGHT } from '../entry/src/main/ets/protocol/Protocol';

function near(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) <= 1e-9, `期望 ${expected}，实际 ${actual}`);
}

test('鼠标的左、中、右键对应协议里的 0、1、2；侧键不转发', () => {
  assert.equal(MouseInput.button(MouseButtons.LEFT), BUTTON_LEFT);
  assert.equal(MouseInput.button(MouseButtons.MIDDLE), BUTTON_MIDDLE);
  assert.equal(MouseInput.button(MouseButtons.RIGHT), BUTTON_RIGHT);
  assert.equal(MouseInput.button(MouseButtons.BACK), null);
  assert.equal(MouseInput.button(MouseButtons.FORWARD), null);
  assert.equal(MouseInput.button(MouseButtons.NONE), null);
});

test('滚轮一格是 Windows 的 120；鸿蒙向下滚为正，竖向要反过来', () => {
  near(MouseInput.wheelY(45), -120);
  near(MouseInput.wheelY(-90), 240);
  // 系统设置成一次滚一行：一格 15，按比例少滚
  near(MouseInput.wheelY(15), -40);
  near(MouseInput.wheelY(-22.5), 60);
});

test('横向滚轮向右为正，和 Windows 一致，不用反', () => {
  near(MouseInput.wheelX(45), 120);
  near(MouseInput.wheelX(-45), -120);
});

test('Ctrl+滚轮：向上滚一格放大 e 的 1/3 次方倍，向下一格缩小同样多', () => {
  near(MouseInput.zoomFactor(-45), Math.exp(1 / 3));
  near(MouseInput.zoomFactor(45), Math.exp(-1 / 3));
  near(MouseInput.zoomFactor(-90), Math.exp(2 / 3));
  near(MouseInput.zoomFactor(-45) * MouseInput.zoomFactor(45), 1);
});
