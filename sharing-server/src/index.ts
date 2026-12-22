/**
 * Public entry point for `@rajbos/ai-engineering-fluency-sharing-server`.
 *
 * Downstream servers compose this package instead of forking it:
 *
 * ```ts
 * import { createApp, startServer, registerSchemaExtension, requireBearerAuth } from '@rajbos/ai-engineering-fluency-sharing-server';
 *
 * registerSchemaExtension('vendor', (db) => db.exec(`CREATE TABLE IF NOT EXISTS ...`));
 *
 * const app = createApp({ extend: (a) => a.route('/api/vendor', vendorRoutes) });
 * await startServer(app);
 * ```
 */

export { createApp, type CreateAppOptions } from './app.js';
export { renderNavExtra, navExtraMiddleware, type NavLink, type NavVariables } from './nav.js';
export {
	startServer,
	initDbWithRetry,
	restoreFromBackupWithRetry,
	registerShutdownHandlers,
	type StartServerOptions,
} from './lifecycle.js';

// Built-in route apps, so a downstream server can remount them under a different path.
export { api } from './routes/api.js';
export { dashboard } from './routes/dashboard.js';

// Reuse the member-safe projection rather than exposing admin queries to team members.
export {
	getTeamInsights,
	parseTeamDays,
	type TeamInsights,
	type TeamMember,
	type UsageCohort,
	type TeamBreakdowns,
	type DimensionSlice,
	type DimensionTrend,
	type TeamActivity,
	type ActivityTotals,
	type ActivityModeKey,
	type NamedActivitySlice,
	type TeamPracticeInsights,
	type SkillCandidateSlice,
	type PracticeCorrectionsTotals,
	type CorrectionRepositorySlice,
	type PracticeNamedSlice,
	type McpAdoptionSlice,
	type TeamPracticeFluency,
	type FluencyStageCount,
	type FluencyCategoryDistribution,
	type PracticeTrendPoint,
	type AdminPracticeUser,
} from './teamInsights.js';
export { computeTeamPracticeInsights, computeTeamPracticeInsightsFromRows, computeAdminPracticeInsights } from './teamPracticeInsights.js';
export { computeTeamPracticeDeltas, computeTeamPracticeDeltasFromRows, type TeamPracticeDeltas, type PracticeDeltaSignal } from './teamPracticeDeltas.js';

// Team budget (issue #2804, team side) — the member-safe status is the team aggregate;
// the per-member proximity is admin-only and must only be served behind an admin check.
export {
	computeTeamBudgetStatus,
	computeAdminBudgetMembers,
	setTeamBudget,
	clearTeamBudget,
	validateTeamBudgetPayload,
	budgetStateForPct,
	resolveThresholds,
	DEFAULT_WARNING_THRESHOLD_PCT,
	DEFAULT_EXCEEDED_THRESHOLD_PCT,
	type TeamBudgetStatus,
	type TeamBudgetMemberProximity,
	type TeamBudgetPayload,
	type BudgetState,
} from './teamBudget.js';

// Weekly digest webhook (issue #2804 §4) — aggregate team payloads only.
export {
	buildTeamDigest,
	currentDigestPeriod,
	sendDigest,
	runDigestNow,
	maybeSendScheduledDigest,
	getDigestConfigFromEnv,
	adaptPayloadForUrl,
	digestMarkdown,
	formatDigestLabel,
	type DigestChatTarget,
	type WeeklyDigestPayload,
	type DigestPeriod,
	type DigestConfig,
	type DigestSendResult,
	type ScheduledDigestResult,
} from './digest.js';

// Auth — reuse so downstream endpoints authenticate the *same* user as core uploads.
// This is what makes the two datasets joinable on `user_id`.
export {
	requireBearerAuth,
	validateGitHubToken,
	githubTokenUploadsAllowed,
	type BearerAuthKind,
	checkIpRateLimit,
	checkUploadRateLimit,
	type AuthVariables,
} from './auth.js';

// Server-issued upload tokens: the bearer credential clients send to /api.
export {
	UPLOAD_TOKEN_PREFIX,
	createUploadToken,
	listUploadTokens,
	revokeUploadToken,
	revokeAllUploadTokens,
	isUploadTokenFormat,
	type UploadTokenSummary,
} from './uploadTokens.js';

export {
	COOKIE_NAME,
	OAUTH_STATE_COOKIE,
	sessionCookieName,
	oauthStateCookieName,
	SESSION_MAX_AGE,
	encodeSession,
	decodeSession,
	makeClaims,
	assertSessionSecretConfigured,
	shouldUseSecureCookies,
	csrfTokenForSession,
	csrfTokenMatches,
	type SessionClaims,
} from './session.js';

export { getSessionUserFromRequest, resolveSessionUser, revokeUserSessions } from './sessionUser.js';

export {
	getDb,
	closeDb,
	registerSchemaExtension,
	restoreFromBackup,
	backupToAzureFiles,
	isBackupOverwriteBlocked,
	getBackupStatus,
	BACKUP_GENERATIONS,
	type BackupState,
	type BackupStatus,
	syncAdminLogins,
	getAdminBindings,
	getPinnedAdminIds,
	upsertUser,
	getUserById,
	getUserByGithubId,
	upsertUpload,
	deleteUploadsForDays,
	getUploadsForUser,
	getAllUsers,
	getAllUploads,
	upsertUserFluencyScore,
	getUserFluencyScore,
	getAdminUserSummaries,
	getAdminDailyTotals,
	getAdminPracticeRows,
	upsertTeamBudget,
	deleteTeamBudget,
	getTeamBudgets,
	logAudit,
	getRecentAuditLog,
	getDigestState,
	recordDigestSend,
	monthDayRange,
	getTeamMonthSpend,
	getTeamMemberMonthSpend,
	getTeamDailyTotals,
	type TeamBudgetKind,
	type TeamBudgetRow,
	type AuditLogRow,
	type DigestStateRow,
	type TeamMonthSpend,
	type TeamMemberMonthSpend,
	type TeamDailyTotalRow,
	type SchemaExtension,
	type UserRow,
	type UserUsageSummary,
	type AdminDailyRow,
	type UploadRow,
	type AdminUploadRow,
	type AdminPracticeRow,
	type AdminBindingRow,
	type UploadEntry,
	type UploadPractice,
} from './db.js';
