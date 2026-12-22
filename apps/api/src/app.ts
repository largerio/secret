import { OpenAPIHono } from "@hono/zod-openapi";
import { CAP_CHALLENGE_EXPIRES_MS, CAP_CHALLENGE_SIZE } from "@largerio/secret-shared";
import { INSTANCE_LIMITS } from "@largerio/secret-shared/site";
import { Hono, type MiddlewareHandler } from "hono";
import { type BuildInfo, UNKNOWN_BUILD } from "./buildInfo.js";
import { type AppConfig, pageConfigOf } from "./config.js";
import type { AppDatabase } from "./db/index.js";
import { createHealthCheck, createReadiness } from "./health.js";
import { type Logger, log } from "./logger.js";
import { availableMemory, createMemory, type Memory, SMALL_BODY } from "./memory.js";
import {
	type AppMetrics,
	createMetrics,
	createMetricsHandler,
	createRequestMetrics,
} from "./metrics.js";
import { createWriteAuth } from "./middleware/auth.js";
import { bodyLimitsOf, createBodyLimits } from "./middleware/bodyLimit.js";
import { createCloseAfterError } from "./middleware/connection.js";
import { createErrorHandler } from "./middleware/errorHandler.js";
import { createMemoryGuard } from "./middleware/memoryGuard.js";
import { busyToHttp, problem } from "./middleware/problem.js";
import {
	classifyNotesPath,
	createClientAddress,
	createRateLimit,
	type NotesRateClass,
	type RateLimitResult,
} from "./middleware/rateLimit.js";
import { createRequestId, createRequestLogger } from "./middleware/requestContext.js";
import { createCors, createSecurityHeaders } from "./middleware/security.js";
import { createNotesService } from "./notes/service.js";
import { createCapRoutes } from "./routes/cap.js";
import { createCrawlerRoutes } from "./routes/crawlers.js";
import { createDescription } from "./routes/description.js";
import { noteErrorToHttp } from "./routes/notes/errorStatus.js";
import { createNotesRoutes } from "./routes/notes/index.js";
import { renderReference } from "./routes/reference.js";
import { HTML_CONTENT_TYPE } from "./site/files.js";
import type { Site } from "./site/load.js";
import { createSiteRoutes } from "./site/routes.js";
import type { StorageBackend } from "./storage/index.js";

export interface AppEnv {
	Variables: {
		requestId: string;
	};
}

export interface CreateAppDeps {
	readonly db: AppDatabase;
	readonly serverKey: Buffer;
	readonly storage: StorageBackend;
	readonly config: AppConfig;
	/** Injectable for tests; defaults to the process-wide structured logger. */
	readonly logger?: Logger;
	/**
	 * Shared with what runs beside the app (the purge counter around the
	 * storage, the sweep); a fresh registry by default.
	 */
	readonly metrics?: AppMetrics;
	/** What large bodies may take; sized to the process's memory by default. */
	readonly memory?: Memory;
	/** Version and revision, read at startup (readBuildInfo). */
	readonly build?: BuildInfo;
	/** The web app (loadSite), served beside the API; without it, the API alone. */
	readonly site?: Site | undefined;
}

export interface CreatedApp {
	readonly app: Hono<AppEnv>;
	/** Rate limiters whose sweep timers must be cleared on shutdown. */
	readonly rateLimiters: ReadonlyArray<RateLimitResult>;
	/** Shutdown has begun: readiness answers 503 from now on. */
	readonly drain: () => void;
}

/** Probed every few seconds by orchestrators and load balancers. */
const HEALTH_PATHS = ["/api/health", "/api/health/live", "/api/health/ready"];

const METRICS_PATH = "/api/metrics";

/** Where the versioned API lives (PROTOCOL.md, "Conventions"). */
const API_PATH = "/api/v1";

/**
 * Assemble the Hono application: middleware, body limits, rate limiting, auth,
 * the notes service, and all routes. Pure with respect to I/O — it neither
 * starts an HTTP server nor schedules the cleanup job, so it can be exercised
 * with `app.request()` in tests.
 */
export function createApp(deps: CreateAppDeps): CreatedApp {
	const { db, serverKey, storage, config } = deps;
	const logger = deps.logger ?? log;
	const build = deps.build ?? UNKNOWN_BUILD;
	const metrics =
		deps.metrics ?? createMetrics({ db, build, quotaBytes: config.storageQuotaBytes, logger });
	const bodyLimits = bodyLimitsOf(config);
	const memory =
		deps.memory ??
		createMemory({
			total: availableMemory(),
			// A chunk, or a note of its size with the form that carries it.
			kept: bodyLimits.chunk + SMALL_BODY,
		});

	// robots.txt and the sitemap: the API's, though outside /api/.
	const crawlers = createCrawlerRoutes(config.appUrl);
	const siteRoutes = deps.site ? createSiteRoutes(deps.site, config, crawlers.paths) : undefined;

	const app = new Hono<AppEnv>();

	app.onError(
		createErrorHandler({
			debug: config.debug,
			logger,
			toHttpException: (err) => noteErrorToHttp(err) ?? busyToHttp(err),
		}),
	);

	app.notFound((c) => siteRoutes?.notFound(c) ?? problem(c, 404, "not_found", "Not found"));

	// First so every later middleware, handler and the error handler can
	// correlate their log lines with this request. Health probes are skipped:
	// an orchestrator polling every few seconds would drown the log. So is a
	// scrape, unless it fails (a wrong token, say), and so are the web app's
	// files, a score of them on a page's first load.
	app.use("*", createRequestId());
	app.use(
		"*",
		createRequestLogger(logger, {
			skipPaths: HEALTH_PATHS,
			quietPaths: [METRICS_PATH, ...(siteRoutes?.staticPaths ?? [])],
		}),
	);
	app.use("*", createRequestMetrics(metrics));

	const apiSecurityHeaders = createSecurityHeaders();
	app.use("*", siteRoutes ? siteRoutes.securityHeaders(apiSecurityHeaders) : apiSecurityHeaders);
	app.use("*", createCors([new URL(config.appUrl).origin]));

	// Around the limits and the auth below, which answer before reading a body.
	app.use("*", createCloseAfterError());

	app.use("*", createMemoryGuard(memory, [...HEALTH_PATHS, METRICS_PATH]));

	app.use("*", createBodyLimits(bodyLimits, memory));

	// Per-IP rate limits, one bound per endpoint class:
	//   create   30/min — the scarcest resource (every call stores a new note)
	//   read     60/min — reads, deletes and upload finalization
	//   exists   60/min — one per note opened; see below
	//   chunks  200/min — one upload fans out into many chunk requests
	//
	// `exists` used to be the tightest bound at 20/min, on the theory that it is
	// the cheapest endpoint to abuse. That traded a protection that does not
	// exist for a real outage: note IDs are 12-char nanoids (~72 bits), so
	// enumeration is impossible regardless of the limit (SECURITY.md says as
	// much), while *every* note page view spends one — so 20 note opens a minute
	// froze the endpoint for everyone sharing the bucket, which behind the
	// bundled reverse proxy means all users at once.
	//
	// rateLimitMultiplier scales every bound for deployments where many
	// legitimate users share one apparent address (corporate NAT, VPN, or a
	// proxy the instance was not told about: ADDRESS_HEADER, TRUSTED_PROXIES).
	//
	// Every limiter counts a client under the same key, from one resolver.
	const clientAddress = createClientAddress({
		trustedProxies: config.trustedProxies,
		addressHeader: config.addressHeader,
		xffDepth: config.xffDepth,
	});
	const scale = (max: number) => Math.ceil(max * config.rateLimitMultiplier);
	const limit = (max: number) =>
		createRateLimit({ windowMs: 60_000, max: scale(max), clientAddress });

	const createLimit = limit(30);
	const readLimit = limit(60);
	const existsLimit = limit(60);
	const chunksLimit = limit(200);
	// One browser write costs 1 challenge + 1 redeem; 60/min stays generous for
	// multi-tab use while capping free Proof-of-Work challenge generation.
	const capRateLimit = limit(60);

	// One limiter per request (see classifyNotesPath): layering these as separate
	// app.use() rules stacked them, since Hono runs every middleware that matches.
	const notesPrefix = "/api/v1/notes";
	const byClass: Record<NotesRateClass, MiddlewareHandler> = {
		create: createLimit.middleware,
		read: readLimit.middleware,
		exists: existsLimit.middleware,
		chunks: chunksLimit.middleware,
	};
	const notesRateLimit: MiddlewareHandler = (c, next) =>
		byClass[classifyNotesPath(c.req.path)](c, next);
	// A single registration: Hono's `/notes/*` also matches `/notes` itself, so
	// adding `app.use(notesPrefix, …)` as well counted every JSON create twice
	// and halved its bound.
	app.use(`${notesPrefix}/*`, notesRateLimit);

	// Reads return note ciphertext that may be burn-after-read: a 200 without
	// cache directives is heuristically cacheable (RFC 9111 §4.2.2), so a CDN or
	// the browser cache could replay a note after the row is destroyed.
	app.use(`${notesPrefix}/*`, async (c, next) => {
		await next();
		c.header("Cache-Control", "no-store");
	});

	// --- Unversioned routes ---

	app.use("/api/health/*", async (c, next) => {
		await next();
		c.header("Cache-Control", "no-store");
	});

	// Liveness: the process answers. It touches nothing, so a slow or failing
	// dependency never gets a working process restarted.
	app.get("/api/health/live", (c) => c.json({ status: "ok" as const }));

	// Readiness: the database and the storage answer, and no shutdown has begun.
	const readiness = createReadiness(createHealthCheck(db, storage));
	app.get("/api/health/ready", async (c) => {
		const report = await readiness.check();
		return c.json(report, report.status === "ok" ? 200 : 503);
	});

	// The readiness report, plus what an operator looks for. The volume stored
	// is not public: it is in the metrics. `bundle` is the digest of the web app
	// served, which anyone can compare with a release's (bundle.ts).
	const quotaBytes = config.storageQuotaBytes > 0 ? config.storageQuotaBytes : null;
	const bundle = deps.site?.digest ?? null;
	app.get("/api/health", async (c) => {
		const report = await readiness.check();
		return c.json(
			{
				...report,
				storage: { quotaBytes },
				version: build.version,
				revision: build.revision,
				bundle,
			},
			report.status === "ok" ? 200 : 503,
		);
	});

	// Off unless METRICS_TOKEN is set: a 404, like any unknown route.
	if (config.metricsToken !== "") {
		app.get(METRICS_PATH, createMetricsHandler(metrics, config.metricsToken));
	}

	app.route("/", crawlers.routes);

	// --- Cap: Cap's own format, not versioned, specified in PROTOCOL.md ("Proof of work") ---

	app.use("/api/cap/*", capRateLimit.middleware);
	app.route(
		"/api/cap",
		createCapRoutes(undefined, {
			challengeCount: config.capChallengeCount,
			challengeSize: CAP_CHALLENGE_SIZE,
			challengeDifficulty: config.capDifficulty,
			expiresMs: CAP_CHALLENGE_EXPIRES_MS,
		}),
	);

	// --- Versioned API (v1) ---

	const v1 = new OpenAPIHono<AppEnv>();

	// Write authentication is attached route by route, to the writes that need
	// it: a format 1 read is a POST too, and needs none.
	v1.route(
		"/notes",
		createNotesRoutes(
			createNotesService({
				db,
				serverKey,
				storage,
				metrics,
				limits: config,
				transfers: memory.transfers,
			}),
			{ writeAuth: createWriteAuth(config.apiKeys) },
		),
	);

	// The limits of the pages' settings, and only them: the pages and the
	// clients of the API are told the same.
	const pageConfig = pageConfigOf(config);
	const limits = Object.fromEntries(INSTANCE_LIMITS.map((limit) => [limit, pageConfig[limit]]));
	v1.get("/config", (c) => c.json(limits));

	const openapi = () =>
		JSON.stringify(
			v1.getOpenAPI31Document({
				openapi: "3.1.0",
				info: {
					title: "Secret API",
					version: build.version,
					description:
						"Zero-knowledge encrypted note and file sharing API. Data is encrypted client-side before transmission; the server never sees plaintext. Creating or deleting a note takes an API key or a proof of work (PROTOCOL.md, Authentication).",
				},
				// Without it, the tools that load this call /notes at the site's root.
				servers: [{ url: API_PATH }],
			}),
		);
	v1.get("/openapi.json", createDescription("application/json", openapi));
	v1.get(
		"/docs",
		createDescription(HTML_CONTENT_TYPE, () => renderReference(JSON.parse(openapi()), API_PATH)),
	);

	app.route(API_PATH, v1);

	// On paths of its own, the 404 aside: a route that matched every path would
	// be the pattern every request is logged and counted under (matchedRoute).
	if (siteRoutes) {
		app.route("/", siteRoutes.routes);
	}

	return {
		app,
		rateLimiters: [createLimit, readLimit, existsLimit, chunksLimit, capRateLimit],
		drain: readiness.drain,
	};
}
