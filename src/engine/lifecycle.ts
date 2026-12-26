// A lifecycle request can still fail after the renderer has drained its edits.
// Keep native keyboard shortcuts and late dialog callbacks from making edits
// that the submitted ticket cannot cover. Restore interaction on refusal.
let handoffs = 0;

export function settingsHandoffActive(): boolean {
  return handoffs !== 0;
}

export async function duringSettingsHandoff<T>(action: () => Promise<T>): Promise<T> {
  handoffs++;
  document.body.inert = true;
  try {
    return await action();
  } finally {
    handoffs--;
    if (!handoffs) document.body.inert = false;
  }
}
