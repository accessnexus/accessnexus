export * from './types.js';
export { classifyExpression, type ExprClass, type ExprKind } from './classify.js';
export { buildMatrix, buildMatrixRow, commandScope } from './matrix.js';
export { findHoles } from './findings.js';
export { buildReport, renderText, toJson, remediationBlock } from './render.js';
export { fetchSnapshot, rowsToSnapshot, type SourceOptions } from './source.js';
export { buildSnapshot, serializeSnapshot, parseSnapshot, diffSnapshots, renderDiffText, SNAPSHOT_FORMAT, SNAPSHOT_VERSION, type AccessSnapshot, type AccessDiff } from './diff.js';
export { parseBlackboxOptions, runBlackbox, mergeBlackbox, blackboxFindings, type BlackboxResult, type ExposedTable } from './blackbox.js';
