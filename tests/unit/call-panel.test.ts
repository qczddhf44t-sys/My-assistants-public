import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectLanguage, languageName } from '../../web/src/lib/callPrefs.ts';

test('call panel auto language detection guesses common languages', () => {
  assert.equal(detectLanguage('Bonjour, est-ce que tu peux m’aider avec mon mémoire ?'), 'fr-FR');
  assert.equal(detectLanguage('Hey, can you add this to the clone app for me?'), 'en-US');
  assert.equal(detectLanguage('Hola, ¿puedes ayudarme con esto por favor? Gracias'), 'es-ES');
  assert.equal(detectLanguage('مرحبا كيف حالك'), 'ar-SA');
  assert.equal(detectLanguage(''), null);
  assert.equal(detectLanguage('42'), null);
});

test('call panel language names fall back by base language', () => {
  assert.equal(languageName('fr-FR'), 'Français');
  assert.equal(languageName('fr-CA'), 'Français');
  assert.equal(languageName('xx-YY'), 'xx-YY');
});
