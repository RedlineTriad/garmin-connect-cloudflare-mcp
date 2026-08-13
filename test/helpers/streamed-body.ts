export function streamedBody(
  chunks: Uint8Array[],
  cancel: () => void = () => undefined,
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
    cancel,
  });
}
