// An error the server sent no message for reads as a sentence on screen, not a status code.
import { expect, it } from "vitest";
import { ApiError } from "../src/api.ts";

it("gives an ApiError without a server message a readable one", () => {
	expect(new ApiError(500, "http_error").message).toBe("The server did not answer. Try again in a moment.");
	expect(new ApiError(404, "not_found").message).toBe("The request was refused (not found).");
	expect(new ApiError(400, "invalid", "That name is taken.").message).toBe("That name is taken.");
	expect(new ApiError(503, "bad_response").code).toBe("bad_response");
});
