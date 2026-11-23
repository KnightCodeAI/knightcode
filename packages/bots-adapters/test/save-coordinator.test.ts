// A computer's save generations on Postgres (skipped without BOTS_TEST_DATABASE_URL): from the Worker's
// save-coordinator.test.ts, case by case, on `computer_saves` and `computer_snapshots` instead of the computer object's
// SQLite; one case added for what Postgres changes: two processes taking leases at once.
import { scopedDatabase } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Lease, SaveCoordinator } from "@knightcode/bots-core/computers";

describe.skipIf(!testServerUrl)("save coordinator", () => {
	let database: TestDatabase;
	const pools: pg.Pool[] = [];
	let accountId = "";

	/** One process's view of the database. */
	const processDatabase = () => {
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		pools.push(pool);
		return scopedDatabase(pool);
	};

	/**
	 * A coordinator whose uploads take a moment, record their generation as they start and end, and can be made to crash
	 * or to wait until released.
	 */
	const newCoordinator = (computer: string, db = processDatabase()) => {
		const started: number[] = [];
		const uploads: number[] = [];
		let crash = false;
		let gate: Promise<void> | undefined;
		const coordinator = new SaveCoordinator(db, accountId, computer, async (lease: Lease) => {
			started.push(lease.generation);
			await new Promise((resolve) => setTimeout(resolve, 10));
			await gate;
			if (crash) {
				crash = false;
				throw new Error("upload crashed mid-way");
			}
			uploads.push(lease.generation);
		});
		const holdUploads = () => {
			let release = () => {};
			gate = new Promise((resolve) => (release = resolve));
			return () => {
				gate = undefined;
				release();
			};
		};
		return { coordinator, started, uploads, crashNext: () => void (crash = true), holdUploads };
	};

	beforeAll(async () => {
		database = await createTestDatabase();
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		accountId = `acct-${crypto.randomUUID().slice(0, 8)}`;
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0)", [accountId]);
		await owner.end();
	}, 120_000);

	afterAll(async () => {
		for (const pool of pools) await pool.end();
		await database?.drop();
	});

	it("never publishes a stale save and keeps the previous generation on a crash", async () => {
		const { coordinator, started, uploads, crashNext, holdUploads } = newCoordinator("computer-a");
		const lease = (job: string) => coordinator.acquire(job);
		// Job b's lease is taken while a uploads (on the Worker the order was fixed; here a's check is its own query).
		const release = holdUploads();
		const a = coordinator.save(await lease("job-a"));
		await expect.poll(() => started).toContain(1);
		const leaseB = await lease("job-b");
		release();
		const b = coordinator.save(leaseB);
		await expect(a).rejects.toThrow(/fenced/);
		expect((await b).generation).toBe(2);
		// Job a's upload ran to the end, but its generation was never published.
		expect(uploads).toContain(1);
		crashNext();
		await expect(coordinator.save(await lease("job-c"))).rejects.toThrow(/crashed/);
		expect((await coordinator.latestCompleted())?.generation).toBe(2);
		// A lease that was fenced before it began never uploads at all.
		const d = await lease("job-d");
		await lease("job-e");
		await expect(coordinator.save(d)).rejects.toThrow(/fenced/);
		expect(uploads).not.toContain(d.generation);
	});

	it("gives two processes taking leases at once distinct generations, and only the newest publishes", async () => {
		const first = newCoordinator("computer-shared");
		const second = newCoordinator("computer-shared");
		const leases = await Promise.all([
			first.coordinator.acquire("one"),
			second.coordinator.acquire("two"),
			first.coordinator.acquire("three"),
		]);
		expect(leases.map((lease) => lease.generation).sort()).toEqual([1, 2, 3]);
		const newest = leases.find((lease) => lease.generation === 3)!;
		const results = await Promise.allSettled(
			leases.map((lease) => (lease === newest ? second : first).coordinator.save(lease)),
		);
		expect(results.filter((result) => result.status === "fulfilled")).toEqual([
			{ status: "fulfilled", value: { generation: 3 } },
		]);
		expect((await first.coordinator.latestCompleted())?.generation).toBe(3);
	});

	it("restores a snapshot only when its generation matches the latest save", async () => {
		const { coordinator } = newCoordinator("computer-b");
		const saveGeneration = async (generation: number) => {
			let lease = await coordinator.acquire("save");
			while (lease.generation < generation) lease = await coordinator.acquire("save");
			await coordinator.save(lease);
		};
		const snapshotGeneration = (generation: number) =>
			coordinator.recordSnapshot({ id: `snap-b-${generation}`, generation, createdAt: Date.now() });
		const restoreSource = async () => {
			const plan = await coordinator.restorePlan();
			return plan.kind === "snapshot"
				? `snapshot:${plan.handle.generation}`
				: plan.kind === "archive"
					? `archive:${plan.generation}`
					: "fresh";
		};
		expect(await restoreSource()).toBe("fresh");
		await saveGeneration(3);
		await snapshotGeneration(2);
		expect(await restoreSource()).toBe("archive:3");
		await snapshotGeneration(3);
		expect(await restoreSource()).toBe("snapshot:3");
	});

	it("ignores a snapshot unused for 30 days", async () => {
		let now = Date.UTC(2026, 0, 1);
		const coordinator = new SaveCoordinator(
			processDatabase(),
			accountId,
			"computer-c",
			async () => {},
			() => now,
		);
		await coordinator.save(await coordinator.acquire("save"));
		await coordinator.recordSnapshot({ id: "snap-c-1", generation: 1, createdAt: now });
		now += 31 * 86_400_000;
		expect(await coordinator.restorePlan()).toEqual({ kind: "archive", generation: 1 });
	});
});
