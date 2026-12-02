const owners = new Map<string, number>();
export const takeoverActive = (userId: string) => (owners.get(userId) ?? 0) > 0;
export const beginTakeover = (userId: string) => owners.set(userId,(owners.get(userId) ?? 0)+1);
export const endTakeover = (userId: string) => {const n=(owners.get(userId) ?? 1)-1;if(n)owners.set(userId,n);else owners.delete(userId);};

// A paste request must belong to the same connected control socket and display.
const clipboardSessions = new Map<string, { userId: string; botId: string; screenId: string }>();
export const validClipboardSession = (id: string) => /^[0-9a-f]{32}$/.test(id);
export function registerClipboardSession(id: string, userId: string, botId: string, screenId: string) {
  if (!validClipboardSession(id) || clipboardSessions.has(id)) return () => {};
  clipboardSessions.set(id, { userId, botId, screenId });
  return () => { clipboardSessions.delete(id); };
}
export function clipboardScreen(id: string, userId: string, botId: string) {
  const session = clipboardSessions.get(id);
  return session?.userId === userId && session.botId === botId ? session.screenId : undefined;
}
