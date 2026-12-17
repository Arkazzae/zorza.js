// The address of the error table that a coded error links to. The source keeps it empty: messages are written in
// full. The production build writes the table of its version here (tools/error-codes.ts), and both error classes,
// EngineError (assert.ts) and PackError (asset/pack-format.ts), read it, so a chunk that holds both holds it once.
export const ERRORS_LINK = '';
