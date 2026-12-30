// ============================================
// AccessNexus
// Prove who can access what in your Supabase
// ============================================

// Core API
export { definePermissions } from './core/permissions/index.js';
export { policy } from './core/policy/index.js';
export { rpc } from './core/rpc/index.js';
export { channel } from './core/realtime/index.js';
export { edgeFunction } from './core/functions/index.js';
export { defineEnum } from './core/enum/index.js';
export { tenantInvitations } from './core/tenancy/index.js';
export type { TenantInvitationsOptions } from './core/tenancy/index.js';
export { defineConfig, defineSchema, table } from './core/schema/index.js';
export type { DefineConfigOptions, AccessNexusTarget, ResolvedConfig } from './core/schema/builders.js';
export { defineSeed } from './core/seed/builders.js';
export { defineAccessTests } from './simulate/tests.js';
export type { AccessExpectation, AccessTestCase, AccessTestsDef, AccessTestsInput } from './simulate/tests.js';
export type { AccessUser } from './simulate/claims.js';
export { trigger } from './core/triggers/index.js';

// Core types
export type {
  Adapter, AuditLogTrigger, ColumnDef, ColumnInput, ColumnType, CustomTrigger, ForeignKeyAction, FunctionNamesOf, FunctionsOf, GeneratedOutput, GenericSchema,
  GenericTable, InsertOf, AccessNexusConfig, NullableType,
  // Permissions types
  AllPermission, AnyPermission, PermissionLevel, PermissionsDef, PermissionsInput, ResourcePermissions, TenantConfig, TenantScope,
  PolicyOperation, PolicyRule, PublicSchema, RowOf,
  // Realtime types
  ChannelAccess, ChannelDef, ChannelRule, TableRealtime,
  // Edge Function types
  EdgeFunctionAuth, EdgeFunctionDef, EdgeFunctionFields,
  EnumDef,
  // RPC types
  RpcDef,
  RpcLanguage, RpcReturnType, RpcTableReturn, RpcSetofReturn, RpcSecurity, RpcVolatility, ScalarType, SchemaDef, SeedSqlOptions, SoftDeleteTrigger, LockColumnsTrigger,
  // Supabase Database type helpers
  SupabaseDatabase,
  SupabaseSchemaInput,
  SupabaseTableDef, TableDef, TableNamesOf, TablePolicies, TableTriggers, TablesOf, TriggerEvent,
  TriggerForEach,
  // Trigger types
  TriggerRule, UpdateOf, UpdatedAtTrigger, WithCheckMode,
  KeepAtLeastOneTrigger, MemberOfTenantTrigger, OnAuthUserCreatedTrigger, SameTenantTrigger
} from './core/types/index.js';

// Adapters
export { SupabaseAdapter } from './adapters/supabase/index.js';
export type { SupabaseAdapterOptions } from './adapters/supabase/index.js';

