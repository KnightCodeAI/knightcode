// The `supervisor` entry point (compose's docker-computers profile): runs Docker computers for bots-api and bots-worker
// (supervisor.ts). It alone mounts the Docker socket, so it only listens on the server's own network.
//   SUPERVISOR_TOKEN (required), DOCKER_HOST (unix:///var/run/docker.sock), BOTS_COMPUTER_IMAGE
//   (knightcode-computer:local), BOTS_COMPUTER_CPUS (2), BOTS_COMPUTER_MEMORY_MB (6144), PORT (8090)
import { hostname } from "node:os";
import { dockerEngine } from "./engine.ts";
import { createSupervisor } from "./supervisor.ts";

const token = process.env.SUPERVISOR_TOKEN?.trim();
if (!token || token.length < 24)
	throw new Error("SUPERVISOR_TOKEN must be set to a random value of at least 24 characters");
const positive = (value: string | undefined, fallback: number) => (Number(value) > 0 ? Number(value) : fallback);

const server = createSupervisor({
	engine: dockerEngine(process.env.DOCKER_HOST?.trim() || "unix:///var/run/docker.sock"),
	token,
	image: process.env.BOTS_COMPUTER_IMAGE?.trim() || "knightcode-computer:local",
	// Docker names a container's host after its id, which is how the supervisor joins each computer's network.
	self: hostname(),
	// The same size as a hosted computer.
	limits: {
		cpus: positive(process.env.BOTS_COMPUTER_CPUS, 2),
		memoryMb: positive(process.env.BOTS_COMPUTER_MEMORY_MB, 6144),
		pids: 4096,
	},
});
const port = positive(process.env.PORT, 8090);
server.listen(port, "0.0.0.0", () => console.info(`computer supervisor listening on ${port}`));
// Computers keep running across a supervisor restart; the computer's alarm finds them again.
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => server.close(() => process.exit(0)));
