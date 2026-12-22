import type { Hono } from "hono";
import { type AppEnv, createApp } from "../app.js";
import { UNKNOWN_BUILD } from "../buildInfo.js";
import { type AppConfig, parseConfig } from "../config.js";
import type { AppDatabase } from "../db/index.js";
import { createLogger, type Logger } from "../logger.js";
import { createMemory, type Memory } from "../memory.js";
import { createMetrics } from "../metrics.js";
import { createNotesService, type NotesService } from "../notes/service.js";
import type { Site } from "../site/load.js";
import type { StorageBackend } from "../storage/index.js";

export interface TestApp {
	readonly app: Hono<AppEnv>;
	/** Clears the rate limiters' sweep timers. */
	readonly stop: () => void;
}

/**
 * The application as the server assembles it (middleware, body and rate
 * limits, auth, error handler) over the given database and storage,
 * configured from `env` as an operator would. Every test request comes from
 * the same address, so the per-IP bounds are raised a hundredfold. Request
 * logs stay quiet unless `logger` takes them; the routes' own log lines
 * still reach the console, where tests watch them.
 */
export function createTestApp(options: {
	readonly db: AppDatabase;
	readonly serverKey: Buffer;
	readonly storage: StorageBackend;
	readonly env?: Record<string, string>;
	/** The web app (loadSite), served beside the API. */
	readonly site?: Site;
	/** Where the app's own log lines go, requests' included: nowhere by default. */
	readonly logger?: Logger;
	/** What large bodies may take: by default, what the server would give them. */
	readonly memory?: Memory;
}): TestApp {
	const config = testConfig(options.serverKey, { RATE_LIMIT_MULTIPLIER: "100", ...options.env });
	const created = createApp({
		db: options.db,
		serverKey: options.serverKey,
		storage: options.storage,
		config,
		logger: options.logger ?? createLogger({ write: () => {} }),
		site: options.site,
		...(options.memory ? { memory: options.memory } : {}),
	});
	return {
		app: created.app,
		stop: () => {
			for (const limiter of created.rateLimiters) limiter.cleanup();
		},
	};
}

/** The notes service alone, configured from `env` as the app would be. */
export function createTestNotesService(options: {
	readonly db: AppDatabase;
	readonly serverKey: Buffer;
	readonly storage: StorageBackend;
	readonly env?: Record<string, string>;
	/** What ciphertexts may take on their way to their readers: plenty by default. */
	readonly memory?: Memory;
}): NotesService {
	const config = testConfig(options.serverKey, options.env);
	return createNotesService({
		db: options.db,
		serverKey: options.serverKey,
		storage: options.storage,
		metrics: createMetrics({
			db: options.db,
			build: UNKNOWN_BUILD,
			quotaBytes: config.storageQuotaBytes,
			logger: createLogger({ write: () => {} }),
		}),
		limits: config,
		transfers: (options.memory ?? createMemory({ total: 64 * 1024 * 1024 })).transfers,
	});
}

function testConfig(serverKey: Buffer, env: Record<string, string> = {}): AppConfig {
	return parseConfig({
		SERVER_ENCRYPTION_KEY: serverKey.toString("base64"),
		...env,
	} as NodeJS.ProcessEnv);
}
