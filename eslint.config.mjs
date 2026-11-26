import js from '@eslint/js';
import ts from 'typescript-eslint';
export default ts.config(
  {ignores:['**/dist/**','node_modules/**','.local/**','web/src/avatar/shapes.gen.ts']},
  js.configs.recommended,
  ...ts.configs.recommended,
  {files:['server/src/**/*.ts','web/src/**/*.{ts,tsx}'],languageOptions:{globals:{console:'readonly',process:'readonly',Buffer:'readonly',URL:'readonly',AbortController:'readonly',AbortSignal:'readonly',fetch:'readonly',setTimeout:'readonly',clearTimeout:'readonly',setInterval:'readonly',clearInterval:'readonly',NodeJS:'readonly',window:'readonly',document:'readonly',location:'readonly',navigator:'readonly',localStorage:'readonly',requestAnimationFrame:'readonly',cancelAnimationFrame:'readonly',EventSource:'readonly',CustomEvent:'readonly',WebSocket:'readonly',FormData:'readonly',File:'readonly',Blob:'readonly',performance:'readonly',Audio:'readonly',AudioContext:'readonly',MediaRecorder:'readonly',HTMLElement:'readonly',HTMLTextAreaElement:'readonly',Element:'readonly',MessageEvent:'readonly',KeyboardEvent:'readonly',React:'readonly',atob:'readonly',btoa:'readonly',MediaStream:'readonly',ResizeObserver:'readonly',MouseEvent:'readonly',IntersectionObserver:'readonly',getComputedStyle:'readonly',crypto:'readonly'}},rules:{'@typescript-eslint/no-explicit-any':'off','@typescript-eslint/no-unused-vars':['error',{argsIgnorePattern:'^_',varsIgnorePattern:'^_',caughtErrors:'none'}],'@typescript-eslint/no-unused-expressions':['error',{allowTernary:true,allowShortCircuit:true}],'no-useless-assignment':'off','no-empty':'off','no-undef':'off'}},
);
