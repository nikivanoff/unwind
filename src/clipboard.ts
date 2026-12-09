/**
 * Put text on the clipboard through the desktop app.
 *
 * The page itself may not write to the clipboard: the app refuses every web permission except
 * the meeting recorder's microphone, so navigator.clipboard.writeText fails ("Copying to the
 * clipboard is not available here", 0.3.x). The desktop side writes it instead.
 */
export async function copyText(text: string): Promise<void> {
  const bridge = (window as unknown as { pendant?: { request(method: string, args?: Record<string, unknown>): Promise<unknown> } }).pendant;
  if (bridge) { await bridge.request('copyText', { text }); return; }
  await navigator.clipboard.writeText(text);
}
