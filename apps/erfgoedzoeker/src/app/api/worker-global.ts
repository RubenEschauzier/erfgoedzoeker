// promise-polyfill (via fetch-sparql-endpoint) reads Node's `global` when there is no `window`, as in a worker.
(globalThis as { global?: unknown }).global ??= globalThis;
