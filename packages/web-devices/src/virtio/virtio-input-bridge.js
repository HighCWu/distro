// SPDX-License-Identifier: MIT

import { DOM_CODE_TO_EVDEV } from "../wayland/wayland-compositor.js";

export const EV_SYN = 0x00;
export const EV_KEY = 0x01;
export const EV_REL = 0x02;
export const EV_ABS = 0x03;

export const SYN_REPORT = 0x00;

export const REL_X = 0x00;
export const REL_Y = 0x01;
export const REL_HWHEEL = 0x06;
export const REL_WHEEL = 0x08;

export const ABS_X = 0x00;
export const ABS_Y = 0x01;

export const BTN_LEFT = 0x110;
export const BTN_RIGHT = 0x111;
export const BTN_MIDDLE = 0x112;
export const BTN_SIDE = 0x113;
export const BTN_EXTRA = 0x114;

export const DOM_BUTTON_TO_EVDEV = Object.freeze({
  0: BTN_LEFT,
  1: BTN_MIDDLE,
  2: BTN_RIGHT,
  3: BTN_SIDE,
  4: BTN_EXTRA,
});

export const VIRTIO_DOM_CODE_TO_EVDEV = Object.freeze({
  ...DOM_CODE_TO_EVDEV,
  NumpadMultiply: 55,
  NumLock: 69,
  ScrollLock: 70,
  Numpad7: 71,
  Numpad8: 72,
  Numpad9: 73,
  NumpadSubtract: 74,
  Numpad4: 75,
  Numpad5: 76,
  Numpad6: 77,
  NumpadAdd: 78,
  Numpad1: 79,
  Numpad2: 80,
  Numpad3: 81,
  Numpad0: 82,
  NumpadDecimal: 83,
  NumpadEnter: 96,
  NumpadDivide: 98,
  PrintScreen: 99,
  Pause: 119,
  ContextMenu: 127,
});

export function createVirtioKeyboardConfig(overrides = {}) {
  const keyCodes = Array.from(new Set(Object.values(VIRTIO_DOM_CODE_TO_EVDEV))).sort(
    (a, b) => a - b,
  );
  return {
    name: "wasys-virtio-keyboard",
    evBits: {
      [EV_SYN]: [SYN_REPORT],
      [EV_KEY]: keyCodes,
    },
    ...overrides,
  };
}

export function createVirtioPointerConfig(options = {}) {
  const {
    width = 1280,
    height = 720,
    absolute = true,
    name = "wasys-virtio-pointer",
    ...overrides
  } = options;
  const maxX = Math.max(1, (width | 0) - 1);
  const maxY = Math.max(1, (height | 0) - 1);
  const evBits = {
    [EV_SYN]: [SYN_REPORT],
    [EV_KEY]: [BTN_LEFT, BTN_RIGHT, BTN_MIDDLE, BTN_SIDE, BTN_EXTRA],
    [EV_REL]: [REL_X, REL_Y, REL_WHEEL, REL_HWHEEL],
  };
  const cfg = {
    name,
    evBits,
    ...overrides,
  };
  if (absolute) {
    evBits[EV_ABS] = [ABS_X, ABS_Y];
    cfg.absInfo = cfg.absInfo ?? {
      [ABS_X]: { min: 0, max: maxX },
      [ABS_Y]: { min: 0, max: maxY },
    };
  }
  return cfg;
}

function dispatchBatch(device, batch) {
  if (!device || batch.length === 0) return false;
  if (typeof device.sendEvents === "function") {
    device.sendEvents(batch);
    return true;
  }
  if (typeof device.sendEvent === "function") {
    for (let i = 0; i < batch.length; i++) {
      device.sendEvent(batch[i]);
    }
    return true;
  }
  return false;
}

function resolveKeyCode(domCodeOrEvdev) {
  if (typeof domCodeOrEvdev === "number") {
    return Number.isInteger(domCodeOrEvdev) && domCodeOrEvdev > 0 ? domCodeOrEvdev : 0;
  }
  if (typeof domCodeOrEvdev === "string") {
    return VIRTIO_DOM_CODE_TO_EVDEV[domCodeOrEvdev] ?? 0;
  }
  return 0;
}

function resolveButtonCode(domButtonOrEvdev) {
  if (!Number.isInteger(domButtonOrEvdev)) return 0;
  if (domButtonOrEvdev >= 0x100) return domButtonOrEvdev;
  return DOM_BUTTON_TO_EVDEV[domButtonOrEvdev] ?? 0;
}

/**
 * Translates DOM keyboard/pointer/wheel events into Linux `virtio-input`
 * (`EV_KEY`, `EV_REL`, `EV_ABS`, `EV_SYN`) event batches.
 */
export function createVirtioInputBridge(options = {}) {
  const {
    keyboard = null,
    pointer = null,
    element = null,
    windowTarget = null,
    pointerMode = "absolute",
    width: initialWidth = 1280,
    height: initialHeight = 720,
    preventDefault = true,
  } = options;

  let width = Math.max(1, initialWidth | 0);
  let height = Math.max(1, initialHeight | 0);
  const pressedKeys = new Set();
  const pressedButtons = new Set();
  let keyEvents = 0;
  let pointerEvents = 0;
  let wheelEvents = 0;
  let attachedEl = null;
  let attachedWin = null;
  let lastClientX = null;
  let lastClientY = null;

  const synEvent = { type: EV_SYN, code: SYN_REPORT, value: 0 };

  function sendKey(domCodeOrEvdev, value) {
    const code = resolveKeyCode(domCodeOrEvdev);
    if (!code || !keyboard) return false;
    const normValue = value === 2 ? 2 : value ? 1 : 0;
    if (normValue === 0) {
      pressedKeys.delete(code);
    } else {
      pressedKeys.add(code);
    }
    const ok = dispatchBatch(keyboard, [{ type: EV_KEY, code, value: normValue }, synEvent]);
    if (ok) keyEvents += 1;
    return ok;
  }

  function sendPointerMove(x, y, dx = 0, dy = 0) {
    const target = pointer ?? keyboard;
    if (!target) return false;
    const batch = [];
    if (pointerMode === "relative") {
      const rdx = Math.round(dx);
      const rdy = Math.round(dy);
      if (rdx !== 0) batch.push({ type: EV_REL, code: REL_X, value: rdx });
      if (rdy !== 0) batch.push({ type: EV_REL, code: REL_Y, value: rdy });
    } else {
      const clampedX = Math.max(0, Math.min(width - 1, Math.round(x)));
      const clampedY = Math.max(0, Math.min(height - 1, Math.round(y)));
      batch.push({ type: EV_ABS, code: ABS_X, value: clampedX });
      batch.push({ type: EV_ABS, code: ABS_Y, value: clampedY });
    }
    if (batch.length === 0) return false;
    batch.push(synEvent);
    const ok = dispatchBatch(target, batch);
    if (ok) pointerEvents += 1;
    return ok;
  }

  function sendPointerButton(domButtonOrEvdev, pressed) {
    const target = pointer ?? keyboard;
    const code = resolveButtonCode(domButtonOrEvdev);
    if (!target || !code) return false;
    const value = pressed ? 1 : 0;
    if (value === 0) {
      pressedButtons.delete(code);
    } else {
      pressedButtons.add(code);
    }
    const ok = dispatchBatch(target, [{ type: EV_KEY, code, value }, synEvent]);
    if (ok) pointerEvents += 1;
    return ok;
  }

  function sendWheel(deltaY, deltaX = 0) {
    const target = pointer ?? keyboard;
    if (!target) return false;
    const batch = [];
    if (Number.isFinite(deltaY) && deltaY !== 0) {
      batch.push({ type: EV_REL, code: REL_WHEEL, value: deltaY < 0 ? 1 : -1 });
    }
    if (Number.isFinite(deltaX) && deltaX !== 0) {
      batch.push({ type: EV_REL, code: REL_HWHEEL, value: deltaX > 0 ? 1 : -1 });
    }
    if (batch.length === 0) return false;
    batch.push(synEvent);
    const ok = dispatchBatch(target, batch);
    if (ok) wheelEvents += 1;
    return ok;
  }

  function releaseAll() {
    if (keyboard && pressedKeys.size > 0) {
      for (const code of Array.from(pressedKeys)) {
        dispatchBatch(keyboard, [{ type: EV_KEY, code, value: 0 }, synEvent]);
      }
      pressedKeys.clear();
    }
    const pTarget = pointer ?? keyboard;
    if (pTarget && pressedButtons.size > 0) {
      for (const code of Array.from(pressedButtons)) {
        dispatchBatch(pTarget, [{ type: EV_KEY, code, value: 0 }, synEvent]);
      }
      pressedButtons.clear();
    }
  }

  function resize(nextWidth, nextHeight) {
    width = Math.max(1, nextWidth | 0);
    height = Math.max(1, nextHeight | 0);
  }

  function scalePointer(ev) {
    if (!attachedEl) return { x: 0, y: 0 };
    const rect =
      typeof attachedEl.getBoundingClientRect === "function"
        ? attachedEl.getBoundingClientRect()
        : { left: 0, top: 0, width, height };
    const rw = rect.width > 0 ? rect.width : width;
    const rh = rect.height > 0 ? rect.height : height;
    const cx = Number.isFinite(ev?.clientX) ? ev.clientX : 0;
    const cy = Number.isFinite(ev?.clientY) ? ev.clientY : 0;
    return {
      x: ((cx - (rect.left ?? 0)) * width) / rw,
      y: ((cy - (rect.top ?? 0)) * height) / rh,
    };
  }

  function onKeyDown(ev) {
    if (preventDefault) ev?.preventDefault?.();
    sendKey(ev?.code, ev?.repeat ? 2 : 1);
  }

  function onKeyUp(ev) {
    if (preventDefault) ev?.preventDefault?.();
    sendKey(ev?.code, 0);
  }

  function onBlur() {
    lastClientX = null;
    lastClientY = null;
    releaseAll();
  }

  function onPointerMove(ev) {
    const cx = Number.isFinite(ev?.clientX) ? ev.clientX : 0;
    const cy = Number.isFinite(ev?.clientY) ? ev.clientY : 0;
    const dx = Number.isFinite(ev?.movementX)
      ? ev.movementX
      : lastClientX === null
        ? 0
        : cx - lastClientX;
    const dy = Number.isFinite(ev?.movementY)
      ? ev.movementY
      : lastClientY === null
        ? 0
        : cy - lastClientY;
    lastClientX = cx;
    lastClientY = cy;
    const pos = scalePointer(ev);
    sendPointerMove(pos.x, pos.y, dx, dy);
  }

  function onPointerDown(ev) {
    if (preventDefault) ev?.preventDefault?.();
    const pos = scalePointer(ev);
    if (pointerMode === "absolute") {
      sendPointerMove(pos.x, pos.y, 0, 0);
    }
    sendPointerButton(ev?.button ?? 0, true);
  }

  function onPointerUp(ev) {
    if (preventDefault) ev?.preventDefault?.();
    sendPointerButton(ev?.button ?? 0, false);
  }

  function onWheel(ev) {
    if (preventDefault) ev?.preventDefault?.();
    sendWheel(ev?.deltaY ?? 0, ev?.deltaX ?? 0);
  }

  function detach() {
    releaseAll();
    if (attachedWin && typeof attachedWin.removeEventListener === "function") {
      attachedWin.removeEventListener("keydown", onKeyDown);
      attachedWin.removeEventListener("keyup", onKeyUp);
      attachedWin.removeEventListener("blur", onBlur);
    }
    if (attachedEl && typeof attachedEl.removeEventListener === "function") {
      attachedEl.removeEventListener("pointermove", onPointerMove);
      attachedEl.removeEventListener("pointerdown", onPointerDown);
      attachedEl.removeEventListener("pointerup", onPointerUp);
      attachedEl.removeEventListener("wheel", onWheel);
    }
    attachedEl = null;
    attachedWin = null;
  }

  function attach(el, winTarget = null) {
    detach();
    attachedEl = el ?? null;
    attachedWin = winTarget ?? el?.ownerDocument?.defaultView ?? null;
    if (attachedWin && typeof attachedWin.addEventListener === "function") {
      attachedWin.addEventListener("keydown", onKeyDown);
      attachedWin.addEventListener("keyup", onKeyUp);
      attachedWin.addEventListener("blur", onBlur);
    }
    if (attachedEl && typeof attachedEl.addEventListener === "function") {
      attachedEl.addEventListener("pointermove", onPointerMove);
      attachedEl.addEventListener("pointerdown", onPointerDown);
      attachedEl.addEventListener("pointerup", onPointerUp);
      attachedEl.addEventListener("wheel", onWheel, { passive: !preventDefault });
    }
  }

  if (element || windowTarget) {
    attach(element, windowTarget);
  }

  function getStats() {
    return {
      keyEvents,
      pointerEvents,
      wheelEvents,
      pressedKeys: pressedKeys.size,
      pressedButtons: pressedButtons.size,
      width,
      height,
    };
  }

  return {
    sendKey,
    sendPointerMove,
    sendPointerButton,
    sendWheel,
    releaseAll,
    resize,
    attach,
    detach,
    destroy: detach,
    getStats,
  };
}
