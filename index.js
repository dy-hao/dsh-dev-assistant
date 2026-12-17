// Backward-compatible Host entry. The package manifest (exports["."]) points at
// entry.js; this shim keeps older direct imports of `index.js` working, including
// a plugin loader that may still hold the former entry path.
export { name, inject, apply, createRuntime } from './entry.js';