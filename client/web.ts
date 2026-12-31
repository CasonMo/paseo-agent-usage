import type { PlatformOSType } from "react-native";

interface ControlKey {
  type: string;
  key: string;
  repeat?: boolean;
  defaultPrevented?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  currentTarget: { click(): void };
  preventDefault(): void;
  stopPropagation(): void;
}

export function buttonPressProps(os: PlatformOSType, disabled: boolean, onPress: () => void, dismiss?: () => void) {
  if (disabled || os !== "web") return { onPress: disabled ? undefined : onPress };

  function capture(event: ControlKey) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const escape = event.key === "Escape";
    if (escape ? !dismiss : event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || event.type !== "keydown") return;
    if (escape) dismiss?.();
    else event.currentTarget.click();
  }

  return { onPress, onKeyDownCapture: capture, onKeyUpCapture: capture };
}

interface FocusTarget {
  focus(): void;
  ownerDocument?: { activeElement: unknown; body: unknown; hasFocus(): boolean };
}

export function hasButtonFocus(os: PlatformOSType, button: FocusTarget | null) {
  const owner = button?.ownerDocument;
  return os !== "web" || (!!owner?.hasFocus() && owner.activeElement === button);
}

export function focusAfterAction(os: PlatformOSType, target: FocusTarget | null, source: object | null) {
  if (!target) return;
  if (os === "web") {
    const owner = target.ownerDocument;
    if (!owner?.hasFocus() || owner.activeElement === target) return;
    if (owner.activeElement && owner.activeElement !== owner.body && owner.activeElement !== source) return;
  }
  target.focus();
}

export function focusCardHelp(os: PlatformOSType, help: FocusTarget | null) {
  focusAfterAction(os, help, null);
}

declare const window: EventTarget;

export function listenForEscape(os: PlatformOSType, onClose: () => void) {
  if (os !== "web" || typeof window === "undefined") return;
  function handleKey(event: Event) {
    if (!("key" in event) || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  }
  window.addEventListener("keydown", handleKey, true);
  return () => window.removeEventListener("keydown", handleKey, true);
}
