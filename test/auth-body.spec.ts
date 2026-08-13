import { describe, expect, it, vi } from "vitest";

import { FORM_LIMIT_BYTES, readBoundedForm } from "../src/auth";

function streamedBody(chunks: Uint8Array[], cancel = vi.fn()): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
    cancel,
  });
}

describe("bounded form reader", () => {
  it("stops and cancels an oversized chunked body without Content-Length", async () => {
    const cancel = vi.fn();
    const request = new Request("https://example.com/garmin", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: streamedBody(
        [new Uint8Array(FORM_LIMIT_BYTES), new Uint8Array(1), new Uint8Array(10_000)],
        cancel,
      ),
      // @ts-expect-error Node's Request requires duplex for streamed test bodies.
      duplex: "half",
    });
    await expect(readBoundedForm(request)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects a dishonest small Content-Length after crossing the streamed limit", async () => {
    const request = new Request("https://example.com/garmin", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "content-length": "4",
      },
      body: streamedBody([new Uint8Array(FORM_LIMIT_BYTES + 1)]),
      // @ts-expect-error Node's Request requires duplex for streamed test bodies.
      duplex: "half",
    });
    await expect(readBoundedForm(request)).resolves.toBeNull();
  });
});
