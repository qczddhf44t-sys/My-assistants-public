/** Ordinary memory is never a credential store. Conservative rejection is intentional. */
export const containsSecret = (text:string) => /(?:sk-[a-zA-Z0-9_-]{16,}|\b(?:password|passcode|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|bearer|secret)\b|mot de passe)/i.test(text);
