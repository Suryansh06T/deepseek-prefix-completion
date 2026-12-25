/** Pure worker helpers shared by the embedded worker source and unit tests. */

export type WorkerDevice = "webgpu" | "wasm";

export interface BackendAttempt {
  dev: WorkerDevice;
  dtype: string;
}

export interface DtypeChain {
  webgpu?: string[];
  wasm?: string[];
}

export interface ActiveWatchdog<T> {
  promise: Promise<T>;
  activity: () => void;
}

export function selectAttempts(
  want: string,
  hasGpu: boolean,
  supportsFp16: boolean,
  chain?: DtypeChain
): BackendAttempt[] {
  function attemptsFor(dev: WorkerDevice): BackendAttempt[] {
    let list =
      (chain && chain[dev]) || (dev === "webgpu" ? ["fp16"] : ["q8"]);
    if (dev === "webgpu" && !supportsFp16) {
      list = list.filter(
        (dtype) => dtype !== "fp16" && dtype !== "q4f16"
      );
    }
    return list.map((dtype) => ({ dev, dtype }));
  }

  if (want === "wasm") return attemptsFor("wasm");
  if (hasGpu) {
    const gpuAttempts = attemptsFor("webgpu");
    if (want === "auto" || gpuAttempts.length === 0) {
      return gpuAttempts.concat(attemptsFor("wasm"));
    }
    return gpuAttempts;
  }
  return attemptsFor("wasm");
}

export function watchdog<T>(
  promise: Promise<T>,
  stallMs: number,
  msg: string
): ActiveWatchdog<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  let activity = (): void => undefined;
  const guarded = new Promise<T>((resolve, reject) => {
    const arm = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(msg));
      }, stallMs);
    };
    activity = () => {
      if (!settled) arm();
    };
    arm();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    );
  });
  return { promise: guarded, activity: () => activity() };
}

export function validateEmbedding(
  values: ArrayLike<number> | null | undefined,
  subject = "model"
): void {
  if (!values || values.length === 0) {
    throw new Error(`${subject} returned an empty embedding`);
  }
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) {
      throw new Error(`${subject} produced non-finite embeddings`);
    }
  }
}
