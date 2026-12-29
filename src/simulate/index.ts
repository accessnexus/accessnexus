// Access simulation: prove who can and cannot do what from the schema alone (no database).
export { jwtClaims, type AccessUser } from './claims.js';
export { createAccessSimulator, renderChecks, simulateAccess } from './simulate.js';
export type { AccessCheck, AccessRequest, AccessSimulator, AccessVerdict, SimulationWorld } from './simulate.js';
export { checkAccessTests, defineAccessTests, runAccessTests } from './tests.js';
export type {
  AccessExpectation, AccessTestCase, AccessTestIssue, AccessTestReport, AccessTestResult, AccessTestsDef, AccessTestsInput,
} from './tests.js';
export type { TraceNode, Tri } from './evaluate.js';
