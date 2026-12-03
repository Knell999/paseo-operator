/**
 * The logic behind every screen button that calls an RPC, kept outside React so it can be
 * checked without rendering. The call always runs; `onDone` only receives its result.
 */
export async function runRpcAction<Input, Output>(
  call: (input: Input) => Promise<Output>,
  input: Input,
  handlers: { onDone?: (output: Output) => void; onError: (message: string) => void },
) {
  let output: Output;
  try {
    output = await call(input);
  } catch (error) {
    handlers.onError(error instanceof Error ? error.message : String(error));
    return;
  }
  handlers.onDone?.(output);
}
