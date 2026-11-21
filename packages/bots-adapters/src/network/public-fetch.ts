// Copyright 2026 Elie Steinbock and contributors
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// The transport behind every connector request on Node (node-runtime.md decision 20): an undici Agent whose lookup
// checks each address the connection itself resolves, so a name that answered with a public address when the guarded
// fetch checked it cannot answer with a private one when the socket opens (DNS rebinding). The name stays in the URL,
// so TLS and SNI see the real host. Hosts the owner allowed to be private (a development emulator) skip the check, as
// in the guarded fetch. Adapted from the reference project's createAddressCheckedLookup (packages/adapters/src/network/network-address.ts).
import { lookup as dnsLookup } from "node:dns";
import type { LookupFunction } from "node:net";
import { isPublicHost } from "@knightcode/bots-core/connectors";
import { Agent, fetch as undiciFetch } from "undici";

type Resolved = { address: string; family: number };
/** Resolves a name to every address it has; the operating system's resolver by default. */
export type ResolveHostname = (hostname: string) => Promise<Resolved[]>;

const systemResolve: ResolveHostname = (hostname) =>
	new Promise((resolve, reject) =>
		dnsLookup(hostname, { all: true }, (error, addresses) => (error ? reject(error) : resolve(addresses))),
	);

/** Thrown when a connection's resolved address is private; the guarded fetch's message says the same. */
export class PrivateAddressRefused extends Error {
	constructor(hostname: string, address: string) {
		super(`${hostname} (${address}) is a private address; connectors may only reach public ones`);
		this.name = "PrivateAddressRefused";
	}
}

/** A lookup that resolves with `resolve`, refuses any private address unless `hostname` is allowed, then answers. */
export function addressCheckedLookup(resolve: ResolveHostname, allowPrivate: readonly string[]): LookupFunction {
	return (hostname, options, callback) => {
		void resolve(hostname)
			.then((addresses) => {
				if (addresses.length === 0) throw new Error(`${hostname} does not resolve`);
				if (!allowPrivate.includes(hostname))
					for (const { address } of addresses)
						if (!isPublicHost(address)) throw new PrivateAddressRefused(hostname, address);
				const family = typeof options.family === "number" ? options.family : 0;
				const candidates = addresses.filter((entry) => family === 0 || entry.family === family);
				if (candidates.length === 0) throw new Error(`${hostname} has no address of family ${family}`);
				if (options.all) callback(null, candidates);
				else callback(null, candidates[0]!.address, candidates[0]!.family);
			})
			.catch((error: unknown) => callback(error instanceof Error ? error : new Error(String(error)), "", 0));
	};
}

/**
 * One hop for `guardedFetch`'s policy (`FetchPolicy.fetch`): its connections go through the checked lookup above. Hosts
 * in `allowPrivate` (host or host:port, as the policy lists them) are reached like any other, unchecked.
 */
export function publicOnlyFetch(
	allowPrivate: readonly string[] = [],
	resolve: ResolveHostname = systemResolve,
): (url: URL, init: RequestInit) => Promise<Response> {
	const hostnames = allowPrivate.map((host) => host.replace(/:\d+$/, "").replace(/^\[|\]$/g, ""));
	const dispatcher = new Agent({ connect: { lookup: addressCheckedLookup(resolve, hostnames) } });
	// undici's fetch with its own Agent; its Response is the platform's shape, which the callers read.
	return (url, init) => undiciFetch(url, { ...init, dispatcher } as never) as unknown as Promise<Response>;
}
