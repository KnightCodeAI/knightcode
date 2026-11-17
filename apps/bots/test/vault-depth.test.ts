// Logins with several named fields, a password the bot makes without seeing it, and the vault's limits.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { loginField } from "../src/computer/browser-tools.ts";
import type { UserObject } from "../src/user/user-object.ts";
import { loginFields } from "../src/user/vault.ts";
import { generatePassword, type VaultAccess, vaultTools } from "../src/vault/tools.ts";

it("reads any named field of a login, and both older forms", () => {
	const login = JSON.stringify({ "Member ID": "M-42", phone: "+1 555 0100", password: "hunter2" });
	expect(loginFields(login)).toEqual(["Member ID", "phone", "password"]);
	expect([loginField(login, "member id"), loginField(login, "phone"), loginField(login, "password"), loginField(login, "username")]).toEqual(["M-42", "+1 555 0100", "hunter2", undefined]);
	// "user:password" as the editor used to ask for it; a password may hold colons.
	expect([loginField("ada:hun:ter2", "username"), loginField("ada:hun:ter2", "password")]).toEqual(["ada", "hun:ter2"]);
	expect([loginField("hunter2", "password"), loginField("hunter2", "username")]).toEqual(["hunter2", undefined]);
});

it("lists a login's field names without opening it, and refuses what does not belong in a vault", async () => {
	const stub = env.USER.get(env.USER.idFromName("acct-vault-depth"));
	await runInDurableObject(stub, async (instance) => {
		const user = instance as unknown as UserObject;
		const item = await user.vaultPut({ kind: "login", name: "Clinic", origin: "https://clinic.example", value: JSON.stringify({ "member id": "M-42", phone: "555", password: "pw" }) });
		expect(item.fields).toEqual(["member id", "phone", "password"]);
		expect(JSON.stringify(user.vaultList())).not.toContain("M-42");
		const many = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`f${index}`, "x"]));
		await expect(user.vaultPut({ kind: "login", name: "Too many", origin: "https://a.example", value: JSON.stringify(many) })).rejects.toThrow(/1 to 8 fields/);
		await expect(user.vaultPut({ kind: "api", name: "Big", origin: "https://a.example", value: "x".repeat(16_001) })).rejects.toThrow(/too long/);
		// Variables that change what a command runs are not the vault's to set.
		for (const name of ["PATH", "LD_PRELOAD", "NODE_OPTIONS", "ssh_auth_sock", "2FAST", "has space"])
			await expect(user.vaultPut({ kind: "env", name, value: "x" })).rejects.toThrow();
		expect((await user.vaultPut({ kind: "env", name: "STRIPE_KEY", value: "x" })).name).toBe("STRIPE_KEY");
	});
});

it("makes a password the model never sees and saves it as a login", async () => {
	const saved: { name: string; origin: string; value: string }[] = [];
	const access: VaultAccess = {
		list: async () => saved.map((item, index) => ({ id: `v${index}`, kind: "login", name: item.name, origin: item.origin, fields: ["username", "password"], createdAt: 0 })),
		reveal: async () => "",
		forget: async () => {},
		request: async () => {},
		put: async (input) => {
			saved.push(input);
			return { id: "v0", kind: "login", name: input.name, origin: input.origin, fields: ["username", "password"], createdAt: 0 };
		},
	};
	const run = async (name: string, args: Record<string, unknown>) => {
		const tool = vaultTools(access).find((candidate) => candidate.name === name)!;
		const result = (await tool.execute(args as never, undefined as never, undefined as never)) as { output: { text: string }[]; isError?: boolean };
		return { text: result.output[0]!.text, isError: result.isError ?? false };
	};
	const made = await run("create_login", { name: "Forum", origin: "https://forum.example/signup?x=1", username: "ada" });
	expect(made.isError).toBe(false);
	const { username, password } = JSON.parse(saved[0]!.value) as { username: string; password: string };
	expect(saved[0]!.origin).toBe("https://forum.example");
	expect(username).toBe("ada");
	expect(made.text).not.toContain(password);
	// A second item under the same name would make "the Forum login" ambiguous.
	expect((await run("create_login", { name: "Forum", origin: "https://forum.example", username: "bob" })).isError).toBe(true);
	const listed = await run("list_secrets", {});
	expect(listed.text).toContain("Forum (login, https://forum.example) id v0, fields: username, password");
	expect(listed.text).not.toContain(password);

	const passwords = Array.from({ length: 50 }, generatePassword);
	expect(new Set(passwords).size).toBe(50);
	for (const value of passwords) {
		expect(value).toHaveLength(24);
		expect(/[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value) && /[^A-Za-z0-9]/.test(value)).toBe(true);
	}
});

it("hands the bot's shell its command variables, and nothing of the other kinds", async () => {
	const stub = env.USER.get(env.USER.idFromName("acct-vault-env"));
	await runInDurableObject(stub, async (instance) => {
		const user = instance as unknown as UserObject;
		await user.vaultPut({ kind: "env", name: "T_GREETING", value: "hello-env" });
		await user.vaultPut({ kind: "api", name: "Billing", origin: "https://api.example.com", injection: "bearer", value: "sk_never_exported" });
		expect(await user.vaultEnvironment()).toEqual({ T_GREETING: "hello-env" });
	});
});
