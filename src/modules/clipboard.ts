// Clipboard writes for renderer modules. WebView2 refuses navigator.clipboard
// while the window lacks focus, so a hidden textarea copy is the fallback.

/**
 * Resolves true when the text reached the clipboard by one of the routes. A
 * promise of the text that rejects writes nothing and resolves false.
 */
export function copyText(
  text: string | Promise<string>,
  current: () => boolean = () => true
): Promise<boolean> {
  return typeof text === 'string' ? copyString(text, current) : copyPendingText(text, current);
}

async function copyPendingText(pending: Promise<string>, current: () => boolean): Promise<boolean> {
  // WebKit allows a write only inside the click, so it starts before the text exists.
  const written = writePendingText(pending);
  let text: string;
  try {
    text = await pending;
  } catch {
    return false;
  }
  return (await written) || (current() && copyString(text, current));
}

async function writePendingText(pending: Promise<string>): Promise<boolean> {
  try {
    const blob = pending.then((text) => new Blob([text], { type: 'text/plain' }));
    // A refused write may never read the blob, so its rejection is handled here.
    blob.catch(() => {});
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
    return true;
  } catch {
    return false;
  }
}

async function copyString(text: string, current: () => boolean): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Refused (for example, the window is not focused). Try the fallback.
  }
  return current() && copyWithTextarea(text);
}

function copyWithTextarea(text: string): boolean {
  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    previousFocus?.focus();
  }
}
