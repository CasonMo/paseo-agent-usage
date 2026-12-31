import { Platform } from "react-native";

declare const window: EventTarget;

export function listenForEscape(onClose: () => void) {
  if (Platform.OS !== "web" || typeof window === "undefined") return;
  function handleKey(event: Event) {
    if (!("key" in event) || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  }
  window.addEventListener("keydown", handleKey, true);
  return () => window.removeEventListener("keydown", handleKey, true);
}
